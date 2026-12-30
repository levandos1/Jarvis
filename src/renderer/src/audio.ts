// Hidden "audio host" page: microphone capture → main (speech engine), and TTS playback with the Jarvis polish chain.
import { api, IPC, levels } from './api'
import type { Settings } from '@shared/types'

let settings: Settings | null = null
let micCtx: AudioContext | null = null
let micStream: MediaStream | null = null
let currentMic = ''

const WORKLET = `
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(800); this.n = 0 }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i]
      if (this.n === this.buf.length) {
        let s = 0
        for (let j = 0; j < this.n; j++) s += this.buf[j] * this.buf[j]
        this.port.postMessage({ pcm: this.buf.slice(0), rms: Math.sqrt(s / this.n) })
        this.n = 0
      }
    }
    return true
  }
}
registerProcessor('capture', Capture)
`

let micGen = 0
let micRetryTimer: number | null = null

async function startMic() {
  stopMic()
  const gen = ++micGen
  const id = settings?.micDeviceId ?? 'default'
  currentMic = id
  const baseConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true
  }
  let stream: MediaStream | null = null
  let ctx: AudioContext | null = null
  let workletUrl = ''
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: id === 'default' ? undefined : { exact: id },
          ...baseConstraints
        }
      })
    } catch (e: any) {
      if (id !== 'default' && (e?.name === 'OverconstrainedError' || e?.name === 'NotFoundError')) {
        api.send(IPC.micLog, `saved deviceId ${id.slice(0, 12)}… failed (${e.name}), falling back to default`)
        stream = await navigator.mediaDevices.getUserMedia({ audio: baseConstraints })
      } else {
        throw e
      }
    }
    if (gen !== micGen) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }
    const track = stream.getAudioTracks()[0]
    ctx = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' })
    if (ctx.state === 'suspended') await ctx.resume()
    workletUrl = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }))
    await ctx.audioWorklet.addModule(workletUrl)
    URL.revokeObjectURL(workletUrl)
    workletUrl = ''
    if (gen !== micGen) {
      stream.getTracks().forEach((t) => t.stop())
      void ctx.close()
      return
    }
    micStream = stream
    micCtx = ctx
    const src = micCtx.createMediaStreamSource(micStream)
    const node = new AudioWorkletNode(micCtx, 'capture')
    let chunkCount = 0
    let maxRms = 0
    node.port.onmessage = (e) => {
      const { pcm, rms } = e.data as { pcm: Float32Array; rms: number }
      chunkCount++
      if (rms > maxRms) maxRms = rms
      if (chunkCount === 60) {
        api.send(IPC.micLog, `3s check: chunks=${chunkCount} maxRms=${maxRms.toFixed(5)} ctx=${micCtx?.state} track=${track?.readyState}/${track?.muted ? 'muted' : 'live'}`)
      }
      api.send(IPC.audioChunk, pcm.buffer)
      const micLvl = Math.min(1, rms * 7)
      levels.mic = micLvl
      api.send(IPC.micLevel, micLvl)
    }
    src.connect(node)
    // keep the graph alive without audible output
    const mute = micCtx.createGain()
    mute.gain.value = 0
    node.connect(mute).connect(micCtx.destination)
    api.send(IPC.micLog, `opened "${track?.label || 'unknown'}" sr=${micCtx.sampleRate} ctx=${micCtx.state} muted=${track?.muted}`)
  } catch (e: any) {
    if (workletUrl) URL.revokeObjectURL(workletUrl)
    stream?.getTracks().forEach((t) => t.stop())
    void ctx?.close()
    if (gen !== micGen) return
    console.error('mic failed', e)
    api.send(IPC.micLog, `startMic failed (${id.slice(0, 12)}…): ${e?.name || ''} ${e?.message || e}`)
    micRetryTimer = window.setTimeout(() => {
      micRetryTimer = null
      void startMic()
    }, 4000)
  }
}

function stopMic() {
  micGen++
  if (micRetryTimer !== null) {
    clearTimeout(micRetryTimer)
    micRetryTimer = null
  }
  micStream?.getTracks().forEach((t) => t.stop())
  void micCtx?.close()
  micStream = null
  micCtx = null
}

// ------------------------------------------------------------------ playback
interface PlayingTrack {
  src: AudioBufferSourceNode
  id: string
  buf: AudioBuffer
  fx: boolean
  volume: number
  startedAt: number
  baseOffset: number
}
interface PausedTrack {
  id: string
  buf: AudioBuffer
  fx: boolean
  volume: number
  offset: number
}

let outCtx: AudioContext | null = null
let current: PlayingTrack | null = null
let pausedAudio: PausedTrack | null = null
let analyser: AnalyserNode | null = null
let dryGain: GainNode | null = null
let fxInput: AudioNode | null = null
let fxGain: GainNode | null = null
let duckGain: GainNode | null = null
let outBus: GainNode | null = null
let earconGain: GainNode | null = null
let levelTimer: number | null = null
let stopEpoch = 0
const cancelledIds = new Set<string>()

// WebRTC AEC3 loopback so Chromium's echo canceller receives the exact AudioContext playback reference
let aecActive = false
let aecDest: MediaStreamAudioDestinationNode | null = null
let aecPc1: RTCPeerConnection | null = null
let aecPc2: RTCPeerConnection | null = null
let aecAudioEl: HTMLAudioElement | null = null
let aecGen = 0
let aecConnectTimer: number | null = null

function connectDirectOut() {
  if (!outBus || !outCtx) return
  try {
    outBus.disconnect()
  } catch {}
  outBus.connect(outCtx.destination)
}

function teardownAecLoopback(reconnectDirect = true) {
  aecGen++
  if (aecConnectTimer !== null) {
    clearTimeout(aecConnectTimer)
    aecConnectTimer = null
  }
  aecActive = false
  if (reconnectDirect) connectDirectOut()
  try {
    aecPc1?.close()
  } catch {}
  try {
    aecPc2?.close()
  } catch {}
  if (aecAudioEl) {
    try {
      aecAudioEl.pause()
      aecAudioEl.srcObject = null
      aecAudioEl.remove()
    } catch {}
  }
  aecPc1 = null
  aecPc2 = null
  aecAudioEl = null
  aecDest = null
}

async function setupAecLoopback() {
  if (!outCtx || !outBus) return
  if (settings?.aecLoopback === false) {
    teardownAecLoopback(true)
    api.send(IPC.micLog, 'AEC3 loopback disabled (direct AudioContext output)')
    return
  }
  if (aecActive) return
  teardownAecLoopback(true)
  const gen = ++aecGen
  if (typeof RTCPeerConnection === 'undefined' || !outCtx.createMediaStreamDestination) {
    api.send(IPC.micLog, 'AEC3 loopback unavailable, using direct output')
    return
  }
  try {
    const dest = outCtx.createMediaStreamDestination()
    const pc1 = new RTCPeerConnection()
    const pc2 = new RTCPeerConnection()
    const el = document.createElement('audio')
    el.autoplay = true
    el.style.display = 'none'
    document.body.appendChild(el)

    aecDest = dest
    aecPc1 = pc1
    aecPc2 = pc2
    aecAudioEl = el

    const fallback = (reason: string) => {
      if (gen !== aecGen) return
      api.send(IPC.micLog, `AEC3 loopback fallback to direct output: ${reason}`)
      teardownAecLoopback(true)
    }

    pc1.onicecandidate = (e) => {
      if (e.candidate) void pc2.addIceCandidate(e.candidate).catch(() => {})
    }
    pc2.onicecandidate = (e) => {
      if (e.candidate) void pc1.addIceCandidate(e.candidate).catch(() => {})
    }
    pc2.ontrack = (e) => {
      if (gen !== aecGen) return
      el.srcObject = e.streams[0] ?? new MediaStream([e.track])
      void el.play().catch(() => fallback('audio.play() rejected'))
    }
    const onState = () => {
      if (gen !== aecGen) return
      if (pc2.connectionState === 'connected') {
        if (aecConnectTimer !== null) {
          clearTimeout(aecConnectTimer)
          aecConnectTimer = null
        }
        try {
          outBus?.disconnect()
        } catch {}
        outBus?.connect(dest)
        aecActive = true
        api.send(IPC.micLog, 'AEC3 loopback active')
      } else if (pc2.connectionState === 'failed' || pc2.connectionState === 'disconnected' || pc2.connectionState === 'closed') {
        fallback(`pc2 state=${pc2.connectionState}`)
      }
    }
    pc2.onconnectionstatechange = onState

    for (const track of dest.stream.getTracks()) pc1.addTrack(track, dest.stream)
    const offer = await pc1.createOffer({ offerToReceiveAudio: true })
    if (gen !== aecGen) return
    await pc1.setLocalDescription(offer)
    await pc2.setRemoteDescription(offer)
    const answer = await pc2.createAnswer()
    if (gen !== aecGen) return
    await pc2.setLocalDescription(answer)
    await pc1.setRemoteDescription(answer)

    aecConnectTimer = window.setTimeout(() => {
      if (gen === aecGen && !aecActive) fallback('connect timeout (1500ms)')
    }, 1500)
  } catch (e: any) {
    if (gen !== aecGen) return
    api.send(IPC.micLog, `AEC3 loopback error: ${e?.message || e}`)
    teardownAecLoopback(true)
  }
}

function buildFxChain(ctx: AudioContext, dest: AudioNode): { input: AudioNode; gain: GainNode } {
  const gain = ctx.createGain()
  gain.connect(dest)
  // gentle "digital butler" polish: presence lift, air, short metallic comb, soft limiter
  const hp = ctx.createBiquadFilter()
  hp.type = 'highpass'
  hp.frequency.value = 80
  const presence = ctx.createBiquadFilter()
  presence.type = 'peaking'
  presence.frequency.value = 2400
  presence.Q.value = 0.9
  presence.gain.value = 3.5
  const air = ctx.createBiquadFilter()
  air.type = 'highshelf'
  air.frequency.value = 7000
  air.gain.value = 2.5
  const comp = ctx.createDynamicsCompressor()
  comp.threshold.value = -18
  comp.ratio.value = 3
  const delay = ctx.createDelay(0.05)
  delay.delayTime.value = 0.011
  const fb = ctx.createGain()
  fb.gain.value = 0.22
  const wet = ctx.createGain()
  wet.gain.value = 0.28
  hp.connect(presence).connect(air).connect(comp)
  comp.connect(gain)
  comp.connect(delay)
  delay.connect(fb).connect(delay)
  delay.connect(wet).connect(gain)
  return { input: hp, gain }
}

function ensureOut() {
  if (!outCtx) {
    outCtx = new AudioContext()
    outBus = outCtx.createGain()
    outBus.connect(outCtx.destination)
    earconGain = outCtx.createGain()
    earconGain.connect(outBus)
    analyser = outCtx.createAnalyser()
    analyser.fftSize = 512
    analyser.connect(outBus)
    duckGain = outCtx.createGain()
    duckGain.gain.value = 1
    duckGain.connect(analyser)
    dryGain = outCtx.createGain()
    dryGain.connect(duckGain)
    const fx = buildFxChain(outCtx, duckGain)
    fxInput = fx.input
    fxGain = fx.gain
    void setupAecLoopback()
  }
  return outCtx
}

function setDuck(gain: number) {
  if (!outCtx || !duckGain) return
  const target = Math.max(0, Math.min(1, gain))
  duckGain.gain.cancelScheduledValues(outCtx.currentTime)
  duckGain.gain.setTargetAtTime(target, outCtx.currentTime, 0.025)
}

function clearPaused(emitEnded = false) {
  if (!pausedAudio) return
  const p = pausedAudio
  pausedAudio = null
  if (emitEnded) api.send(IPC.ttsEnded, p.id)
}

function startTrack(ctx: AudioContext, id: string, buf: AudioBuffer, fx: boolean, volume: number, offset = 0) {
  if (current) {
    current.src.onended = null
    try {
      current.src.stop()
      current.src.disconnect()
    } catch {}
    current = null
  }
  const src = ctx.createBufferSource()
  src.buffer = buf
  if (fx) {
    fxGain!.gain.value = volume
    src.connect(fxInput!)
  } else {
    dryGain!.gain.value = volume
    src.connect(dryGain!)
  }
  const clamped = Math.max(0, Math.min(buf.duration, offset))
  current = { src, id, buf, fx, volume, startedAt: ctx.currentTime, baseOffset: clamped }
  src.onended = () => {
    try {
      src.disconnect()
    } catch {}
    if (current?.id === id) current = null
    if (!current) stopLevels()
    api.send(IPC.ttsEnded, id)
  }
  startLevels()
  src.start(0, clamped)
}

function startLevels() {
  if (levelTimer) return
  const data = new Uint8Array(analyser!.fftSize)
  levelTimer = window.setInterval(() => {
    analyser!.getByteTimeDomainData(data)
    let s = 0
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128
      s += v * v
    }
    const ttsLvl = Math.min(1, Math.sqrt(s / data.length) * 4.5)
    levels.tts = ttsLvl
    api.send(IPC.ttsLevel, ttsLvl)
  }, 33)
}
function stopLevels() {
  if (levelTimer) clearInterval(levelTimer)
  levelTimer = null
  levels.tts = 0
  api.send(IPC.ttsLevel, 0)
}

async function play(req: { id: string; wav: Uint8Array; fx: boolean; volume: number }) {
  const myEpoch = stopEpoch
  const ctx = ensureOut()
  if (ctx.state === 'suspended') await ctx.resume()
  try {
    const ab = req.wav.buffer.slice(req.wav.byteOffset, req.wav.byteOffset + req.wav.byteLength) as ArrayBuffer
    const buf = await ctx.decodeAudioData(ab)
    if (myEpoch !== stopEpoch || cancelledIds.delete(req.id)) {
      api.send(IPC.ttsEnded, req.id)
      return
    }
    clearPaused(false)
    setDuck(1)
    startTrack(ctx, req.id, buf, req.fx, req.volume, 0)
  } catch (e) {
    console.error('playback failed', e)
    api.send(IPC.ttsEnded, req.id)
  }
}

async function earcon(kind = 'wake') {
  if (settings && !settings.wakeSound) return
  const ctx = ensureOut()
  if (ctx.state === 'suspended') await ctx.resume()
  const t = ctx.currentTime
  const o = ctx.createOscillator()
  const g = ctx.createGain()
  o.type = 'sine'
  const [f0, f1] = kind === 'sleep' ? [900, 420] : [620, 1240]
  o.frequency.setValueAtTime(f0, t)
  o.frequency.exponentialRampToValueAtTime(f1, t + 0.11)
  g.gain.setValueAtTime(0.0001, t)
  g.gain.exponentialRampToValueAtTime(0.16, t + 0.02)
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2)
  o.connect(g).connect(earconGain ?? ctx.destination)
  o.onended = () => {
    try {
      o.disconnect()
      g.disconnect()
    } catch {}
  }
  o.start(t)
  o.stop(t + 0.22)
}

async function main() {
  settings = await api.invoke(IPC.settingsGet)
  let currentAec = settings?.aecLoopback !== false
  api.on(IPC.settingsChanged, (s: Settings) => {
    const changed = s.micDeviceId !== currentMic
    const aecChanged = (s.aecLoopback !== false) !== currentAec
    currentAec = s.aecLoopback !== false
    settings = s
    if (changed) void startMic()
    if (aecChanged && outCtx) void setupAecLoopback()
  })
  api.on(IPC.ttsPlay, (req: any) => void play(req))
  api.on(IPC.ttsDuck, (gain: number) => setDuck(typeof gain === 'number' ? gain : 1))
  api.on(IPC.ttsPause, () => {
    if (!current || !outCtx) return
    const elapsed = Math.max(0, outCtx.currentTime - current.startedAt)
    const offset = Math.min(current.buf.duration, current.baseOffset + elapsed)
    pausedAudio = { id: current.id, buf: current.buf, fx: current.fx, volume: current.volume, offset }
    const src = current.src
    src.onended = null
    current = null
    try {
      src.stop()
      src.disconnect()
    } catch {}
    stopLevels()
  })
  api.on(IPC.ttsResume, (resumeId?: string) => {
    if (!pausedAudio || !outCtx) {
      if (resumeId) api.send(IPC.ttsEnded, resumeId)
      return
    }
    const p = pausedAudio
    pausedAudio = null
    setDuck(1)
    const id = resumeId || p.id
    const rewind = Math.max(0, p.offset - 0.15)
    void (outCtx.state === 'suspended' ? outCtx.resume() : Promise.resolve()).then(() => {
      startTrack(outCtx!, id, p.buf, p.fx, p.volume, rewind)
    })
  })
  api.on(IPC.ttsStop, (id?: string) => {
    if (id) {
      if (current?.id === id) {
        try {
          current.src.stop()
        } catch {}
      } else {
        if (cancelledIds.size >= 32) cancelledIds.delete(cancelledIds.values().next().value!)
        cancelledIds.add(id)
      }
      return
    }
    stopEpoch++
    cancelledIds.clear()
    clearPaused(true)
    setDuck(1)
    try {
      current?.src.stop()
    } catch {}
  })
  api.on(IPC.audioEarcon, (k: string) => void earcon(k))
  await startMic()
}

void main()
