// Local semantic end-of-turn detection using Pipecat Smart Turn v3 (Whisper-tiny 8s int8 ONNX, ~8 MB).
// Zero Electron imports so it runs safely inside speechWorker.js (worker_threads) and Node unit tests.
import { existsSync, readFileSync } from 'fs'
import { createRequire } from 'module'
import { dirname, join } from 'path'

export const SMART_TURN_SR = 16000
export const SMART_TURN_SECONDS = 8
export const SMART_TURN_SAMPLES = SMART_TURN_SR * SMART_TURN_SECONDS // 128000
export const SMART_TURN_N_FFT = 400
export const SMART_TURN_HOP_LENGTH = 160
export const SMART_TURN_N_MELS = 80
export const SMART_TURN_N_FRAMES = 800
export const SMART_TURN_N_BINS = 1 + SMART_TURN_N_FFT / 2 // 201

/** Keep the most recent 8 s of speech, or left-pad with zeros so speech sits flush at the end of the window. */
export function truncateOrLeftPad(samples: Float32Array): Float32Array {
  const out = new Float32Array(SMART_TURN_SAMPLES)
  if (samples.length >= SMART_TURN_SAMPLES) {
    out.set(samples.subarray(samples.length - SMART_TURN_SAMPLES))
  } else if (samples.length > 0) {
    out.set(samples, SMART_TURN_SAMPLES - samples.length)
  }
  return out
}

// ------------------------------------------------------------------ Slaney mel filterbank (matches transformers)
const F_SP = 200 / 3
const MIN_LOG_HZ = 1000
const MIN_LOG_MEL = MIN_LOG_HZ / F_SP // 15.0
const LOGSTEP = Math.log(6.4) / 27 // ~0.06875177742

function hertzToMelSlaney(freq: number): number {
  return freq >= MIN_LOG_HZ ? MIN_LOG_MEL + Math.log(freq / MIN_LOG_HZ) / LOGSTEP : freq / F_SP
}

function melToHertzSlaney(mel: number): number {
  return mel >= MIN_LOG_MEL ? MIN_LOG_HZ * Math.exp(LOGSTEP * (mel - MIN_LOG_MEL)) : F_SP * mel
}

let cachedMelFilters: Float32Array | null = null
let cachedHann: Float32Array | null = null
let cachedDftCos: Float32Array | null = null
let cachedDftSin: Float32Array | null = null

/** Row-major [SMART_TURN_N_MELS * SMART_TURN_N_BINS] Slaney-normalized mel filterbank matching WhisperFeatureExtractor. */
export function buildSlaneyMelFilters(): Float32Array {
  if (cachedMelFilters) return cachedMelFilters
  const filters = new Float32Array(SMART_TURN_N_MELS * SMART_TURN_N_BINS)
  const melMin = hertzToMelSlaney(0)
  const melMax = hertzToMelSlaney(8000)

  const filterFreqs = new Float64Array(SMART_TURN_N_MELS + 2)
  for (let i = 0; i < filterFreqs.length; i++) {
    filterFreqs[i] = melToHertzSlaney(melMin + ((melMax - melMin) * i) / (SMART_TURN_N_MELS + 1))
  }
  const fftFreqs = new Float64Array(SMART_TURN_N_BINS)
  for (let k = 0; k < SMART_TURN_N_BINS; k++) {
    fftFreqs[k] = (k * (SMART_TURN_SR / 2)) / (SMART_TURN_N_BINS - 1)
  }

  for (let m = 0; m < SMART_TURN_N_MELS; m++) {
    const fLow = filterFreqs[m]
    const fCenter = filterFreqs[m + 1]
    const fHigh = filterFreqs[m + 2]
    const dLow = fCenter - fLow
    const dHigh = fHigh - fCenter
    const enorm = 2 / (fHigh - fLow)
    const rowOff = m * SMART_TURN_N_BINS
    for (let k = 0; k < SMART_TURN_N_BINS; k++) {
      const f = fftFreqs[k]
      const lower = (f - fLow) / dLow
      const upper = (fHigh - f) / dHigh
      const w = Math.max(0, Math.min(lower, upper)) * enorm
      filters[rowOff + k] = w
    }
  }
  cachedMelFilters = filters
  return filters
}

function getHannWindow(): Float32Array {
  if (cachedHann) return cachedHann
  // WhisperFeatureExtractor uses window_function(n_fft, "hann", periodic=True)
  const win = new Float32Array(SMART_TURN_N_FFT)
  for (let n = 0; n < SMART_TURN_N_FFT; n++) {
    win[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / SMART_TURN_N_FFT))
  }
  cachedHann = win
  return win
}

// Fast exact 400-point DFT tables via radix 16 x 25 Cooley-Tukey decomposition (zero external DSP deps)
const N1 = 16
const N2 = 25
let twiddleCos: Float32Array | null = null
let twiddleSin: Float32Array | null = null
let w16Cos: Float32Array | null = null
let w16Sin: Float32Array | null = null
let w25Cos: Float32Array | null = null
let w25Sin: Float32Array | null = null

function ensureFftTables() {
  if (cachedDftCos && cachedDftSin && twiddleCos && twiddleSin && w16Cos && w16Sin && w25Cos && w25Sin) return
  cachedDftCos = new Float32Array(1)
  cachedDftSin = new Float32Array(1)
  w16Cos = new Float32Array(N1 * N1)
  w16Sin = new Float32Array(N1 * N1)
  for (let k = 0; k < N1; k++) {
    for (let n = 0; n < N1; n++) {
      const a = (-2 * Math.PI * k * n) / N1
      w16Cos[k * N1 + n] = Math.cos(a)
      w16Sin[k * N1 + n] = Math.sin(a)
    }
  }
  w25Cos = new Float32Array(N2 * N2)
  w25Sin = new Float32Array(N2 * N2)
  for (let k = 0; k < N2; k++) {
    for (let n = 0; n < N2; n++) {
      const a = (-2 * Math.PI * k * n) / N2
      w25Cos[k * N2 + n] = Math.cos(a)
      w25Sin[k * N2 + n] = Math.sin(a)
    }
  }
  twiddleCos = new Float32Array(N1 * N2)
  twiddleSin = new Float32Array(N1 * N2)
  for (let n1 = 0; n1 < N1; n1++) {
    for (let k2 = 0; k2 < N2; k2++) {
      const a = (-2 * Math.PI * n1 * k2) / SMART_TURN_N_FFT
      twiddleCos[n1 * N2 + k2] = Math.cos(a)
      twiddleSin[n1 * N2 + k2] = Math.sin(a)
    }
  }
}

const fftTmpRe = new Float64Array(SMART_TURN_N_FFT)
const fftTmpIm = new Float64Array(SMART_TURN_N_FFT)
const fftPow = new Float64Array(SMART_TURN_N_BINS)

function computePowerSpectrum400(frame: Float64Array) {
  ensureFftTables()
  const wc16 = w16Cos!
  const ws16 = w16Sin!
  const wc25 = w25Cos!
  const ws25 = w25Sin!
  const tc = twiddleCos!
  const ts = twiddleSin!

  // Step 1: 16 DFTs of length 25 (x[n1 + 16 * n2]), multiply by twiddle W_400^(n1 * k2)
  for (let n1 = 0; n1 < N1; n1++) {
    const outOff = n1 * N2
    for (let k2 = 0; k2 < N2; k2++) {
      let re = 0
      let im = 0
      const wOff = k2 * N2
      for (let n2 = 0; n2 < N2; n2++) {
        const x = frame[n1 + N1 * n2]
        re += x * wc25[wOff + n2]
        im += x * ws25[wOff + n2]
      }
      const twR = tc[outOff + k2]
      const twI = ts[outOff + k2]
      fftTmpRe[outOff + k2] = re * twR - im * twI
      fftTmpIm[outOff + k2] = re * twI + im * twR
    }
  }

  // Step 2: 25 DFTs of length 16 for bins k = k2 + 25 * k1 <= 200
  for (let k2 = 0; k2 < N2; k2++) {
    for (let k1 = 0; k1 < N1; k1++) {
      const k = k2 + N2 * k1
      if (k >= SMART_TURN_N_BINS) break
      let re = 0
      let im = 0
      const wOff = k1 * N1
      for (let n1 = 0; n1 < N1; n1++) {
        const idx = n1 * N2 + k2
        const xr = fftTmpRe[idx]
        const xi = fftTmpIm[idx]
        const wr = wc16[wOff + n1]
        const wi = ws16[wOff + n1]
        re += xr * wr - xi * wi
        im += xr * wi + xi * wr
      }
      fftPow[k] = re * re + im * im
    }
  }
}

/**
 * Exact WhisperFeatureExtractor(chunk_length=8, do_normalize=True) log-mel spectrogram.
 * Returns Float32Array of shape [80, 800] in row-major order (64000 floats).
 */
export function extractWhisperLogMel(samples: Float32Array): Float32Array {
  const padded = truncateOrLeftPad(samples)
  const N = SMART_TURN_SAMPLES

  // Zero-mean unit-variance normalization across the 8 s window (matches WhisperFeatureExtractor.zero_mean_unit_var_norm)
  let sum = 0
  for (let i = 0; i < N; i++) sum += padded[i]
  const mean = sum / N
  let varSum = 0
  for (let i = 0; i < N; i++) {
    const d = padded[i] - mean
    varSum += d * d
  }
  const invStd = 1 / Math.sqrt(varSum / N + 1e-7)

  const norm = new Float64Array(N)
  for (let i = 0; i < N; i++) norm[i] = (padded[i] - mean) * invStd

  const hann = getHannWindow()
  const melFilters = buildSlaneyMelFilters()
  const half = SMART_TURN_N_FFT / 2 // 200
  const frame = new Float64Array(SMART_TURN_N_FFT)
  const out = new Float32Array(SMART_TURN_N_MELS * SMART_TURN_N_FRAMES)

  let globalMax = -Infinity
  for (let t = 0; t < SMART_TURN_N_FRAMES; t++) {
    const base = t * SMART_TURN_HOP_LENGTH - half
    for (let k = 0; k < SMART_TURN_N_FFT; k++) {
      let idx = base + k
      if (idx < 0) idx = -idx
      else if (idx >= N) idx = 2 * (N - 1) - idx
      frame[k] = norm[idx] * hann[k]
    }
    computePowerSpectrum400(frame)
    for (let m = 0; m < SMART_TURN_N_MELS; m++) {
      const fOff = m * SMART_TURN_N_BINS
      let energy = 0
      for (let k = 0; k < SMART_TURN_N_BINS; k++) {
        energy += melFilters[fOff + k] * fftPow[k]
      }
      const logVal = Math.log10(energy > 1e-10 ? energy : 1e-10)
      out[m * SMART_TURN_N_FRAMES + t] = logVal
      if (logVal > globalMax) globalMax = logVal
    }
  }

  const floor = globalMax - 8.0
  for (let i = 0; i < out.length; i++) {
    const v = out[i] < floor ? floor : out[i]
    out[i] = (v + 4.0) / 4.0
  }
  return out
}

function resolveOrtWasmDir(): string {
  try {
    const req = createRequire(import.meta.url)
    const pkgPath = req.resolve('onnxruntime-web/package.json')
    let dist = join(dirname(pkgPath), 'dist')
    const unpacked = dist.replace('app.asar', 'app.asar.unpacked')
    if (existsSync(unpacked)) dist = unpacked
    return dist
  } catch {
    return ''
  }
}

export interface SmartTurnResult {
  probability: number
  complete: boolean
  ms: number
}

export class SmartTurnDetector {
  private ort: any = null
  private session: any = null
  private inputName = 'input_features'
  private outputName = ''
  private loadedPath = ''
  private loading: Promise<boolean> | null = null

  get ready(): boolean {
    return Boolean(this.session)
  }

  get modelPath(): string {
    return this.loadedPath
  }

  load(modelPath: string): Promise<boolean> {
    if (!modelPath || !existsSync(modelPath)) return Promise.resolve(false)
    if (this.session && this.loadedPath === modelPath) return Promise.resolve(true)
    if (this.loading) return this.loading
    const p = this.loadInner(modelPath).finally(() => {
      if (this.loading === p) this.loading = null
    })
    this.loading = p
    return p
  }

  private async loadInner(modelPath: string): Promise<boolean> {
    const t0 = Date.now()
    try {
      const ort = await import('onnxruntime-web/wasm')
      ort.env.wasm.numThreads = 1
      ort.env.wasm.simd = true
      const wasmDir = resolveOrtWasmDir()
      if (wasmDir) {
        ort.env.wasm.wasmPaths = wasmDir.endsWith('/') || wasmDir.endsWith('\\') ? wasmDir : wasmDir + '/'
      }
      const bytes = readFileSync(modelPath)
      const session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        executionMode: 'sequential',
        graphOptimizationLevel: 'all'
      })
      if (this.session) {
        await this.session.release?.().catch(() => {})
      }
      this.ort = ort
      this.session = session
      this.inputName = session.inputNames[0] ?? 'input_features'
      this.outputName = session.outputNames[0] ?? ''
      this.loadedPath = modelPath
      console.log(`[smart-turn] ready in ${Date.now() - t0}ms (${modelPath})`)
      return true
    } catch (e: any) {
      console.warn('[smart-turn] disabled:', e?.message || e)
      this.session = null
      this.loadedPath = ''
      return false
    }
  }

  async predict(samples: Float32Array): Promise<SmartTurnResult | null> {
    if (!this.session || !this.ort) return null
    const t0 = Date.now()
    const feats = extractWhisperLogMel(samples)
    const tensor = new this.ort.Tensor('float32', feats, [1, SMART_TURN_N_MELS, SMART_TURN_N_FRAMES])
    try {
      const outputs = await this.session.run({ [this.inputName]: tensor })
      const out = outputs[this.outputName || Object.keys(outputs)[0]]
      const probability = Number(out?.data?.[0] ?? 0.5)
      return {
        probability,
        complete: probability >= 0.5,
        ms: Date.now() - t0
      }
    } finally {
      tensor.dispose?.()
    }
  }

  async dispose(): Promise<void> {
    const s = this.session
    this.session = null
    this.loadedPath = ''
    if (s) await s.release?.().catch(() => {})
  }
}
