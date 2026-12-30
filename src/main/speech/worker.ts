// Speech worker (runs in a worker_thread): the always-on part. It must stay tiny and never block.
//
//   mic 16 kHz  ->  Silero VAD
//                    └─ while speech is detected: a small streaming RU zipformer decodes live audio and the partial
//                       text is fuzzy-matched against the wake aliases (a cheap "did I hear the name?" gate)
//                    └─ when an utterance ends it is handed to the ASR child process (asr.ts) as a "job"; the heavy
//                       recognisers live there so their memory is freed when idle and decoding never stalls this loop.
import { parentPort } from 'worker_threads'
import { looseWakeGate } from '../../shared/textmatch'
import type { BargeInMode } from '../../shared/types'
import { countMeaningfulBargeWords, isBargeControlPhrase } from '../dialog'
import {
  BARGE_MIN_RMS,
  BARGE_MIN_SPEECH_MS,
  COMMAND_CAP_MS,
  ECHO_GUARD_MS,
  MIN_UTTERANCE_MS,
  SMART_TURN_COMPLETE_PROB,
  SMART_TURN_EXTRA_PATIENCE_MS,
  SMART_TURN_INCOMPLETE_PROB,
  SMART_TURN_TRIGGER_MS,
  UtteranceEndpointer,
  VAD_MIN_SILENCE_SEC,
  WAKE_CAP_MS,
  type SpeechMode
} from './endpointing'
import { SMART_TURN_SAMPLES, SmartTurnDetector } from './smart-turn'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sherpa = require('sherpa-onnx-node')

interface InitMsg {
  type: 'init'
  vad: string
  wakeDir: string
  aliases: string[]
  wakeEnabled: boolean
  bargeInMode?: BargeInMode
  smartTurnPath?: string
  smartTurnEnabled?: boolean
}

const SR = 16000
const PREROLL = Math.floor(SR * 0.5)

let vad: any = null
let wakeRec: any = null
let aliases: string[] = []
let wakeEnabled = true
let bargeInMode: BargeInMode = 'free'
let smartTurnEnabled = true
let smartTurnPath = ''
const smartTurn = new SmartTurnDetector()
let uttGen = 0
let smartTurnCheckedPause = false
let smartTurnInFlight = false

let mode: SpeechMode = 'wake'
let modeTimer: NodeJS.Timeout | null = null
let lastCommandTimeoutMs = 0
let ring: Float32Array[] = []
let ringLen = 0

let inSpeech = false
let utt: Float32Array[] = []
let uttLen = 0
let stream: any = null
let wakeHit = false
let bargeHit = false
let bargeSpeechMs = 0
let startedWhileSpeaking = false
let isSpeaking = false
let lastPartial = ''
let ignoreUntil = 0
let echoMuteUntil = 0
// energy endpointing: VAD alone never ends an utterance while a movie / music is playing
const endpointer = new UtteranceEndpointer()
const CHUNK_MS = (512 / SR) * 1000

const send = (m: any, transfer?: any[]) => parentPort!.postMessage(m, transfer as any)

function pushRing(chunk: Float32Array) {
  ring.push(chunk)
  ringLen += chunk.length
  while (ringLen - ring[0].length >= PREROLL) {
    ringLen -= ring[0].length
    ring.shift()
  }
}

function concat(chunks: Float32Array[], len: number) {
  const out = new Float32Array(len)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}

function concatTail(chunks: Float32Array[], totalLen: number, maxLen: number): Float32Array {
  if (totalLen <= maxLen) return concat(chunks, totalLen)
  const out = new Float32Array(maxLen)
  let skip = totalLen - maxLen
  let off = 0
  for (const c of chunks) {
    if (skip >= c.length) {
      skip -= c.length
      continue
    }
    const slice = skip > 0 ? c.subarray(skip) : c
    skip = 0
    out.set(slice, off)
    off += slice.length
  }
  return out
}

function init(m: InitMsg) {
  try {
    aliases = m.aliases
    wakeEnabled = m.wakeEnabled
    if (m.bargeInMode) bargeInMode = m.bargeInMode
    if (typeof m.smartTurnEnabled === 'boolean') smartTurnEnabled = m.smartTurnEnabled
    if (m.smartTurnPath) {
      smartTurnPath = m.smartTurnPath
      if (smartTurnEnabled) void smartTurn.load(smartTurnPath)
    }
    vad = new sherpa.Vad(
      {
        sileroVad: { model: m.vad, threshold: 0.45, minSilenceDuration: VAD_MIN_SILENCE_SEC, minSpeechDuration: 0.2, windowSize: 512, maxSpeechDuration: 75 },
        sampleRate: SR,
        numThreads: 1,
        debug: false
      },
      60
    )
    const d = m.wakeDir
    wakeRec = new sherpa.OnlineRecognizer({
      featConfig: { sampleRate: SR, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: `${d}/encoder.int8.onnx`, decoder: `${d}/decoder.onnx`, joiner: `${d}/joiner.int8.onnx` },
        tokens: `${d}/tokens.txt`,
        numThreads: 1,
        provider: 'cpu',
        debug: false
      },
      decodingMethod: 'greedy_search',
      enableEndpoint: false
    })
    send({ type: 'ready' })
  } catch (e: any) {
    send({ type: 'error', error: String(e?.stack || e) })
  }
}

function setMode(next: SpeechMode, timeoutMs = 0, silent = false) {
  mode = next
  if (modeTimer) clearTimeout(modeTimer)
  modeTimer = null
  if (next === 'command' && timeoutMs > 0) {
    lastCommandTimeoutMs = timeoutMs
    // Silence window: give up after `timeoutMs` without speech — but never cut the user off mid-sentence.
    const hardStop = Date.now() + timeoutMs + COMMAND_CAP_MS // an utterance that never ends (noise/music) must not hold us forever
    const expire = () => {
      if (inSpeech && Date.now() < hardStop) {
        modeTimer = setTimeout(expire, 400)
        return
      }
      if (inSpeech) forceEnd('timeout')
      mode = 'wake'
      modeTimer = null
      send({ type: 'mode', mode: 'wake', timedOut: true })
    }
    modeTimer = setTimeout(expire, timeoutMs)
  }
  if (!silent) send({ type: 'mode', mode })
}

function startUtterance() {
  inSpeech = true
  uttGen++
  smartTurnCheckedPause = false
  smartTurnInFlight = false
  endpointer.reset()
  wakeHit = false
  bargeHit = false
  bargeSpeechMs = 0
  startedWhileSpeaking = isSpeaking
  lastPartial = ''
  utt = [...ring]
  uttLen = ringLen
  stream = wakeRec.createStream()
  for (const c of ring) stream.acceptWaveform({ sampleRate: SR, samples: c })
  send({ type: 'speech', on: true })
}

function checkBargeText(text: string) {
  if (!isSpeaking || mode !== 'wake' || bargeInMode === 'off' || bargeHit) return
  const hitWake = wakeEnabled && looseWakeGate(text, aliases)
  const hitControl = bargeInMode === 'free' && isBargeControlPhrase(text)
  const hitFree = bargeInMode === 'free' && bargeSpeechMs >= BARGE_MIN_SPEECH_MS && countMeaningfulBargeWords(text) >= 2
  if (hitWake || hitControl || hitFree) {
    bargeHit = true
    if (hitWake) wakeHit = true
    send({ type: 'bargeStart', text, isWake: hitWake, isControl: hitControl })
  }
}

function feedWake(chunk: Float32Array) {
  if (!stream) return
  stream.acceptWaveform({ sampleRate: SR, samples: chunk })
  while (wakeRec.isReady(stream)) wakeRec.decode(stream)
  const text: string = wakeRec.getResult(stream).text || ''
  if (text && text !== lastPartial) {
    lastPartial = text
    send({ type: 'partial', text })
    if (isSpeaking && mode === 'wake') {
      checkBargeText(text)
    } else if (!wakeHit && wakeEnabled && !isSpeaking && looseWakeGate(text, aliases)) {
      wakeHit = true
      send({ type: 'wake', text })
    }
  }
}

const TAIL_PAD = new Float32Array(Math.floor(SR * 0.35))

function endUtterance(segment?: Float32Array, reason = 'vad') {
  inSpeech = false
  uttGen++
  smartTurnCheckedPause = false
  smartTurnInFlight = false
  // Flush the streaming zipformer's lookahead buffer so `partial` contains the full wake word (not e.g. "джар").
  if (stream && wakeRec) {
    try {
      stream.acceptWaveform({ sampleRate: SR, samples: TAIL_PAD })
      if (typeof stream.inputFinished === 'function') stream.inputFinished()
      while (wakeRec.isReady(stream)) wakeRec.decode(stream)
      const flushed: string = wakeRec.getResult(stream).text || ''
      if (flushed) {
        lastPartial = flushed
        if (isSpeaking && mode === 'wake') {
          checkBargeText(flushed)
        } else if (!wakeHit && wakeEnabled && !isSpeaking && looseWakeGate(flushed, aliases)) {
          wakeHit = true
          send({ type: 'wake', text: flushed })
        }
      }
    } catch {}
  }
  const gateHit = wakeHit
  const wasBarge = (isSpeaking || startedWhileSpeaking) && mode === 'wake'
  const didBargeHit = bargeHit
  const partial = lastPartial
  bargeHit = false
  bargeSpeechMs = 0
  startedWhileSpeaking = false
  // Always prefer `utt` when available: it preserves the 500 ms PREROLL before Silero VAD tripped so CTC ASR never loses the first consonant ("Дж" -> "арвис").
  const raw = uttLen > SR * 0.2 ? concat(utt, uttLen) : (segment && segment.length > SR * 0.2 ? segment : concat(utt, uttLen))
  const uttLenAtEnd = raw.length
  const samples = new Float32Array(raw) // own copy so its buffer can be transferred
  stream = null
  utt = []
  uttLen = 0
  send({ type: 'speech', on: false, reason, ms: Math.round((uttLenAtEnd / SR) * 1000), peak: Number(endpointer.peak.toFixed(3)) })

  const commandMode = mode === 'command'
  if (wasBarge && !commandMode) {
    if (bargeInMode === 'off' || !didBargeHit) {
      if (didBargeHit) send({ type: 'bargeCancel' })
      return
    }
    send({ type: 'job', samples, commandMode: bargeInMode === 'free', gateHit, partial, bargeIn: true }, [samples.buffer])
    return
  }
  if (isSpeaking && !commandMode) return
  if (!commandMode && (!wakeEnabled || (!gateHit && samples.length > (WAKE_CAP_MS / 1000) * SR))) return
  if (!commandMode && Date.now() < ignoreUntil) return
  if (commandMode && modeTimer) {
    // Pause the silence timer while ASR decodes this utterance so timedOut never cancels a valid command.
    clearTimeout(modeTimer)
    modeTimer = null
  }
  send({ type: 'job', samples, commandMode, gateHit, partial }, [samples.buffer])
}

/** Drop audio captured from Jarvis's own voice so follow-up listening does not transcribe speaker echo. */
function discardEchoUtterance() {
  if (inSpeech) {
    inSpeech = false
    uttGen++
    smartTurnCheckedPause = false
    smartTurnInFlight = false
    stream = null
    utt = []
    uttLen = 0
    wakeHit = false
    lastPartial = ''
    endpointer.reset()
    send({ type: 'speech', on: false, reason: 'echo_discard' })
  }
  ring = []
  ringLen = 0
  frameBuf = new Float32Array(0)
  try {
    vad?.reset()
  } catch {}
}

/** End the current utterance ourselves (energy / length based) and resync the VAD. */
function forceEnd(reason = 'energy') {
  if (!inSpeech) return
  endUtterance(undefined, reason)
  try {
    vad.reset()
  } catch {}
}

function rms(x: Float32Array) {
  let s = 0
  for (let i = 0; i < x.length; i++) s += x[i] * x[i]
  return Math.sqrt(s / x.length)
}

let frameBuf = new Float32Array(0)

function onAudio(samples: Float32Array) {
  if (!vad || !wakeRec) return
  if (!inSpeech && Date.now() < echoMuteUntil) {
    frameBuf = new Float32Array(0)
    return
  }
  // sherpa VAD wants windowSize (512) aligned frames
  const merged = new Float32Array(frameBuf.length + samples.length)
  merged.set(frameBuf, 0)
  merged.set(samples, frameBuf.length)
  const n = Math.floor(merged.length / 512) * 512
  frameBuf = merged.slice(n)
  for (let off = 0; off < n; off += 512) {
    const copy = new Float32Array(merged.subarray(off, off + 512))
    vad.acceptWaveform(copy)
    const detected = vad.isDetected()
    if (!inSpeech) {
      pushRing(copy)
      if (detected) startUtterance()
    } else {
      const frameRms = rms(copy)
      if (isSpeaking && mode === 'wake' && bargeInMode !== 'off' && detected && frameRms >= BARGE_MIN_RMS) {
        bargeSpeechMs += CHUNK_MS
      }
      utt.push(copy)
      uttLen += copy.length
      feedWake(copy)
      // --- energy endpointing: the speaker is done when their level falls well below their own peak ---
      const ep = endpointer.step({
        rms: frameRms,
        detected,
        mode,
        wakeHit,
        bargeHit,
        chunkMs: CHUNK_MS,
        uttDurationMs: (uttLen / SR) * 1000
      })
      if (ep.shouldEnd) {
        forceEnd()
        continue
      }
      if (ep.quietMs === 0) smartTurnCheckedPause = false
      if (
        smartTurnEnabled &&
        smartTurn.ready &&
        !smartTurnCheckedPause &&
        !smartTurnInFlight &&
        (mode === 'command' || wakeHit || bargeHit) &&
        (uttLen / SR) * 1000 >= MIN_UTTERANCE_MS &&
        ep.quietMs >= SMART_TURN_TRIGGER_MS
      ) {
        smartTurnCheckedPause = true
        smartTurnInFlight = true
        const gen = uttGen
        const tail = concatTail(utt, uttLen, SMART_TURN_SAMPLES)
        void smartTurn
          .predict(tail)
          .then((res) => {
            if (!res || gen !== uttGen || !inSpeech || endpointer.quietRun === 0) return
            if (res.probability >= SMART_TURN_COMPLETE_PROB) {
              send({ type: 'debug', giga: '', partial: `[smart-turn] p=${res.probability.toFixed(2)} (${res.ms}ms) -> end`, gateHit: false })
              forceEnd('smart_turn')
            } else if (res.probability < SMART_TURN_INCOMPLETE_PROB) {
              endpointer.setExtraPatience(SMART_TURN_EXTRA_PATIENCE_MS)
              send({ type: 'debug', giga: '', partial: `[smart-turn] p=${res.probability.toFixed(2)} (${res.ms}ms) -> wait`, gateHit: false })
            }
          })
          .catch(() => {})
          .finally(() => {
            if (gen === uttGen) smartTurnInFlight = false
          })
      }
    }
    while (!vad.isEmpty()) {
      const seg = vad.front(false)
      vad.pop()
      if (inSpeech) endUtterance(seg.samples)
    }
  }
}

parentPort!.on('message', (m: any) => {
  switch (m.type) {
    case 'init':
      init(m)
      break
    case 'audio':
      onAudio(m.samples)
      break
    case 'mode':
      setMode(m.mode, m.timeoutMs || 0, !!m.silent)
      break
    case 'rearmMode':
      if (mode === 'command' && !modeTimer && lastCommandTimeoutMs > 0) {
        setMode('command', lastCommandTimeoutMs, true)
      }
      break
    case 'config':
      if (m.aliases) aliases = m.aliases
      if (typeof m.wakeEnabled === 'boolean') wakeEnabled = m.wakeEnabled
      if (m.bargeInMode) bargeInMode = m.bargeInMode
      if (typeof m.smartTurnEnabled === 'boolean') smartTurnEnabled = m.smartTurnEnabled
      if (typeof m.smartTurnPath === 'string') smartTurnPath = m.smartTurnPath
      if (smartTurnEnabled && smartTurnPath && (!smartTurn.ready || smartTurn.modelPath !== smartTurnPath)) {
        void smartTurn.load(smartTurnPath)
      }
      break
    case 'speaking': {
      const wasSpeaking = isSpeaking
      isSpeaking = !!m.on
      if (!m.on) {
        ignoreUntil = Date.now() + 250
        // Discard any speech buffer captured from Jarvis's own voice during a normal response (mode === 'wake')
        // before follow-up listening opens; never discard during 'command' mode or an active barge-in.
        if (wasSpeaking && mode === 'wake' && !bargeHit) {
          discardEchoUtterance()
          echoMuteUntil = Date.now() + ECHO_GUARD_MS
        }
      }
      break
    }
  }
})
