import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import {
  SMART_TURN_N_FRAMES,
  SMART_TURN_N_MELS,
  SMART_TURN_SAMPLES,
  SmartTurnDetector,
  extractWhisperLogMel,
  truncateOrLeftPad
} from '../src/main/speech/smart-turn.ts'
import {
  SMART_TURN_EXTRA_PATIENCE_MS,
  SMART_TURN_MAX_END_MS,
  UtteranceEndpointer
} from '../src/main/speech/endpointing.ts'

const LOCAL_MODEL = 'E:\\Jarvis\\data\\models\\vad\\smart-turn-v3.2-cpu.onnx'
const LOCAL_VENV_PY = 'E:\\Jarvis\\data\\clone\\venv\\Scripts\\python.exe'
const LOCAL_REF_WAV = 'E:\\Jarvis\\data\\clone\\refs\\ref_01.wav'

function readWavMono16k(path: string): Float32Array {
  const buf = readFileSync(path)
  const sr = buf.readUInt32LE(24)
  const ch = buf.readUInt16LE(22)
  const bps = buf.readUInt16LE(34)
  let off = 12
  let dataStart = 44
  let dataSize = buf.length - 44
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    if (id === 'data') {
      dataStart = off + 8
      dataSize = size
      break
    }
    off += 8 + size + (size & 1)
  }
  const bytesPerSample = bps / 8
  const frames = Math.floor(dataSize / (bytesPerSample * ch))
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const p = dataStart + i * bytesPerSample * ch
    mono[i] = bps === 16 ? buf.readInt16LE(p) / 32768 : buf.readFloatLE(p)
  }
  if (sr === 16000) return mono
  const outLen = Math.floor((mono.length * 16000) / sr)
  const out = new Float32Array(outLen)
  const ratio = sr / 16000
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio
    const lo = Math.floor(pos)
    const hi = Math.min(mono.length - 1, lo + 1)
    out[i] = mono[lo] + (mono[hi] - mono[lo]) * (pos - lo)
  }
  return out
}

test('truncateOrLeftPad left-pads short audio and keeps trailing 8s', () => {
  const short = new Float32Array([1, 2, 3])
  const padded = truncateOrLeftPad(short)
  assert.equal(padded.length, SMART_TURN_SAMPLES)
  assert.equal(padded[0], 0)
  assert.equal(padded[SMART_TURN_SAMPLES - 3], 1)
  assert.equal(padded[SMART_TURN_SAMPLES - 1], 3)

  const long = new Float32Array(SMART_TURN_SAMPLES + 500)
  long[long.length - 1] = 42
  const cut = truncateOrLeftPad(long)
  assert.equal(cut.length, SMART_TURN_SAMPLES)
  assert.equal(cut[cut.length - 1], 42)
})

test('UtteranceEndpointer applies extra patience and resets when speech resumes', () => {
  const ep = new UtteranceEndpointer()
  const base = ep.step({ rms: 0.08, detected: true, mode: 'command', wakeHit: false, chunkMs: 32, uttDurationMs: 600 })
  ep.setExtraPatience(SMART_TURN_EXTRA_PATIENCE_MS)
  const waited = ep.step({ rms: 0.001, detected: false, mode: 'command', wakeHit: false, chunkMs: 32, uttDurationMs: 632 })
  assert.ok(waited.endMs > base.endMs)
  assert.ok(waited.endMs <= SMART_TURN_MAX_END_MS)

  const resumed = ep.step({ rms: 0.08, detected: true, mode: 'command', wakeHit: false, chunkMs: 32, uttDurationMs: 664 })
  assert.equal(ep.extraPatienceMs, 0)
  assert.equal(resumed.quietMs, 0)
})

test('extractWhisperLogMel matches transformers WhisperFeatureExtractor(chunk_length=8)', (t) => {
  if (!existsSync(LOCAL_VENV_PY)) {
    t.skip('local python venv with transformers not present')
    return
  }
  // 2.0 s synthetic speech-like signal
  const sig = new Float32Array(32000)
  for (let i = 0; i < sig.length; i++) {
    const env = Math.sin((Math.PI * i) / sig.length)
    sig[i] = env * (0.4 * Math.sin((2 * Math.PI * 220 * i) / 16000) + 0.25 * Math.sin((2 * Math.PI * 660 * i) / 16000))
  }
  const jsFeats = extractWhisperLogMel(sig)
  assert.equal(jsFeats.length, SMART_TURN_N_MELS * SMART_TURN_N_FRAMES)
  for (let i = 0; i < jsFeats.length; i++) {
    assert.ok(Number.isFinite(jsFeats[i]), `non-finite value at ${i}`)
  }

  const pyCode = [
    'import sys, numpy as np',
    'from transformers import WhisperFeatureExtractor',
    'raw = np.frombuffer(sys.stdin.buffer.read(), dtype=np.float32)',
    'pad = np.pad(raw, (128000 - len(raw), 0), mode="constant")',
    'fe = WhisperFeatureExtractor(chunk_length=8)',
    'out = fe(pad, sampling_rate=16000, return_tensors="np", padding="max_length", max_length=128000, truncation=True, do_normalize=True).input_features[0].astype(np.float32)',
    'sys.stdout.buffer.write(out.tobytes())'
  ].join('; ')
  const res = spawnSync(LOCAL_VENV_PY, ['-c', pyCode], {
    input: Buffer.from(sig.buffer, sig.byteOffset, sig.byteLength),
    maxBuffer: 2 * 1024 * 1024
  })
  assert.equal(res.status, 0, res.stderr.toString())
  const pyFeats = new Float32Array(res.stdout.buffer, res.stdout.byteOffset, res.stdout.byteLength / 4)
  assert.equal(pyFeats.length, jsFeats.length)

  let maxDiff = 0
  let sumDiff = 0
  for (let i = 0; i < jsFeats.length; i++) {
    const d = Math.abs(jsFeats[i] - pyFeats[i])
    if (d > maxDiff) maxDiff = d
    sumDiff += d
  }
  const meanDiff = sumDiff / jsFeats.length
  console.log(`[smart-turn parity] maxDiff=${maxDiff.toExponential(3)} meanDiff=${meanDiff.toExponential(3)}`)
  assert.ok(maxDiff < 1e-2, `maxDiff too large: ${maxDiff}`)
})

test('SmartTurnDetector runs ONNX WASM SIMD inference on real Russian audio', async (t) => {
  if (!existsSync(LOCAL_MODEL)) {
    t.skip('smart-turn-v3.2-cpu.onnx not installed locally')
    return
  }
  const det = new SmartTurnDetector()
  const ok = await det.load(LOCAL_MODEL)
  assert.equal(ok, true)
  try {
    const completeWav = existsSync(LOCAL_REF_WAV)
      ? readWavMono16k(LOCAL_REF_WAV)
      : new Float32Array(32000).fill(0.01)
    // Append 350ms trailing silence like a real VAD pause
    const withPause = new Float32Array(completeWav.length + 5600)
    withPause.set(completeWav, 0)
    const r1 = await det.predict(withPause)
    assert.ok(r1)
    assert.ok(r1.probability >= 0 && r1.probability <= 1)

    // Mid-sentence cut (first 1.6s of utterance, no pause)
    const midCut = completeWav.subarray(0, Math.min(completeWav.length, 25600))
    const r2 = await det.predict(midCut)
    assert.ok(r2)
    assert.ok(r2.probability >= 0 && r2.probability <= 1)
    console.log(`[smart-turn onnx] complete p=${r1.probability.toFixed(3)} (${r1.ms}ms) | midCut p=${r2.probability.toFixed(3)} (${r2.ms}ms)`)
  } finally {
    await det.dispose()
  }
})
