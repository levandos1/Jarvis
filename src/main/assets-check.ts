import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { dirname, join } from 'path'
import type { ModelAsset } from '../shared/types'

const GH = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models'
const HF_JARVIS = 'https://huggingface.co/jgkawell/jarvis/resolve/main/en/en_GB/jarvis'

export const F5_MODEL_URL = 'https://huggingface.co/Misha24-10/F5-TTS_RUSSIAN/resolve/main/F5TTS_v1_Base_v2/model_last_inference.safetensors'
export const F5_MODEL_SHA256 = 'F11E788C8D2D86B8D6E3E2E7A12C583932D2494B015B544793C1924360B474D3'
export const F5_MODEL_BYTES = 1_348_435_761

export interface Def {
  id: string
  name: string
  kind: ModelAsset['kind']
  sizeMB: number
  required: boolean
  note?: string
  /** folder or file (relative to models dir) that must exist to count as installed */
  check: string
  localFiles?: { from: string; dest: string }[]
  files?: { url: string; dest: string }[]
  archive?: { url: string; type: 'tar' | 'zip'; into: string }
}

export const CATALOG: Def[] = [
  {
    id: 'silero-vad',
    name: 'Silero VAD',
    kind: 'vad',
    sizeMB: 1,
    required: true,
    check: 'vad/silero_vad.onnx',
    files: [{ url: `${GH}/silero_vad.onnx`, dest: 'vad/silero_vad.onnx' }]
  },
  {
    id: 'smart-turn-v3',
    name: 'Smart Turn v3 (semantic end-of-turn, 23 langs)',
    kind: 'vad',
    sizeMB: 9,
    required: true,
    note: 'Local 8 MB ONNX model that senses intonation and mid-sentence pauses (including Russian)',
    check: 'vad/smart-turn-v3.2-cpu.onnx',
    files: [{ url: 'https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx', dest: 'vad/smart-turn-v3.2-cpu.onnx' }]
  },
  {
    id: 'wake-ru-zipformer',
    name: 'Wake-word listener (streaming RU zipformer)',
    kind: 'wake',
    sizeMB: 23,
    required: true,
    note: 'Always-on, runs only while someone is talking',
    check: 'wake/sherpa-onnx-streaming-zipformer-small-ru-vosk-int8-2025-08-16',
    archive: { url: `${GH}/sherpa-onnx-streaming-zipformer-small-ru-vosk-int8-2025-08-16.tar.bz2`, type: 'tar', into: 'wake' }
  },
  {
    id: 'whisper-base',
    name: 'Whisper base (fallback English)',
    kind: 'stt',
    sizeMB: 198,
    required: false,
    check: 'stt/sherpa-onnx-whisper-base',
    archive: { url: `${GH}/sherpa-onnx-whisper-base.tar.bz2`, type: 'tar', into: 'stt' }
  },
  {
    id: 'gigaam-ru',
    name: 'GigaAM v3 Russian (best Russian accuracy)',
    kind: 'stt',
    sizeMB: 156,
    required: true,
    note: 'Primary Russian recogniser (runs first on every utterance)',
    check: 'stt/sherpa-onnx-nemo-ctc-punct-giga-am-v3-russian-2025-12-16',
    archive: { url: `${GH}/sherpa-onnx-nemo-ctc-punct-giga-am-v3-russian-2025-12-16.tar.bz2`, type: 'tar', into: 'stt' }
  },
  {
    id: 'parakeet-en',
    name: 'Parakeet-TDT 110M (English, light + accurate)',
    kind: 'stt',
    sizeMB: 108,
    required: true,
    note: 'English recogniser: 3x faster and lighter than Whisper',
    check: 'stt/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8',
    archive: { url: `${GH}/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2`, type: 'tar', into: 'stt' }
  },
  {
    id: 'whisper-small',
    name: 'Whisper small (accurate)',
    kind: 'stt',
    sizeMB: 610,
    required: false,
    check: 'stt/sherpa-onnx-whisper-small',
    archive: { url: `${GH}/sherpa-onnx-whisper-small.tar.bz2`, type: 'tar', into: 'stt' }
  },
  {
    id: 'whisper-turbo',
    name: 'Whisper turbo (best, slower)',
    kind: 'stt',
    sizeMB: 538,
    required: false,
    check: 'stt/sherpa-onnx-whisper-turbo',
    archive: { url: `${GH}/sherpa-onnx-whisper-turbo.tar.bz2`, type: 'tar', into: 'stt' }
  },
  {
    id: 'piper-runtime',
    name: 'Piper speech engine',
    kind: 'tts',
    sizeMB: 22,
    required: true,
    check: 'tts/piper/piper.exe',
    archive: { url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip', type: 'zip', into: 'tts' }
  },
  {
    id: 'ru_RU-jarvis-medium',
    name: 'Русский — Джарвис (локальный CPU, Piper)',
    kind: 'tts',
    sizeMB: 64,
    required: true,
    note: 'Локальная обученная модель Piper (0 ГБ VRAM)',
    check: 'tts/voices/ru_RU-jarvis-medium.onnx',
    localFiles: [
      { from: 'voice/piper/ru_RU-jarvis-medium.onnx', dest: 'tts/voices/ru_RU-jarvis-medium.onnx' },
      { from: 'voice/piper/ru_RU-jarvis-medium.onnx.json', dest: 'tts/voices/ru_RU-jarvis-medium.onnx.json' }
    ]
  },
  {
    id: 'jarvis-high',
    name: 'Jarvis (MCU-style, English) — high',
    kind: 'tts',
    sizeMB: 110,
    required: true,
    note: 'Community Piper model emulating the film voice',
    check: 'tts/voices/jarvis-high.onnx',
    files: [
      { url: `${HF_JARVIS}/high/jarvis-high.onnx`, dest: 'tts/voices/jarvis-high.onnx' },
      { url: `${HF_JARVIS}/high/jarvis-high.onnx.json`, dest: 'tts/voices/jarvis-high.onnx.json' }
    ]
  },
  {
    id: 'f5-jarvis-voice',
    name: 'Джарвис — F5-TTS v2 (основной голос)',
    kind: 'tts',
    sizeMB: 4500,
    required: true,
    note: 'Нейросетевой голос Джарвиса (F5-TTS_RUSSIAN v2 + RUAccent, локальная автоустановка)',
    check: 'f5'
  }
]

export function modelsDir(base: string) {
  return join(base, 'models')
}

export interface AssetCheckOptions {
  packaged?: boolean
  resolveBundled?: (rel: string) => string | null
}

export function isFileValid(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false
    const st = statSync(filePath)
    if (!st.isFile() || st.size <= 0) return false
    if (filePath.toLowerCase().endsWith('.json')) {
      JSON.parse(readFileSync(filePath, 'utf8'))
      return true
    }
    if (filePath.toLowerCase().endsWith('.onnx')) {
      return st.size > 100_000
    }
    return true
  } catch {
    return false
  }
}

export function isF5Installed(base: string, opts?: AssetCheckOptions): boolean {
  const userClone = join(base, 'clone')
  const ckpt = join(userClone, 'f5_ru', 'model_v2.safetensors')
  const vocab = join(userClone, 'f5_ru', 'vocab.txt')
  const refs = join(userClone, 'refs')
  try {
    if (
      existsSync(join(userClone, '.f5-installed.json')) &&
      existsSync(join(userClone, 'f5_server.py')) &&
      existsSync(join(userClone, 'venv', 'Scripts', 'python.exe')) &&
      existsSync(ckpt) &&
      statSync(ckpt).size === F5_MODEL_BYTES &&
      existsSync(vocab) &&
      existsSync(refs) &&
      readdirSync(refs).some((f) => f.endsWith('.wav'))
    ) {
      return true
    }
  } catch {}
  if (!opts?.packaged && opts?.resolveBundled) {
    const devModel = opts.resolveBundled('voice/f5_ru/model_v2.safetensors')
    if (devModel) {
      const devVoice = dirname(dirname(devModel))
      const devVocab = join(devVoice, 'f5_ru', 'vocab.txt')
      const hasWav = (d: string) => existsSync(d) && readdirSync(d).some((f) => f.endsWith('.wav'))
      return (
        existsSync(join(devVoice, 'f5_server.py')) &&
        existsSync(join(devVoice, '.venv', 'Scripts', 'python.exe')) &&
        existsSync(devVocab) &&
        (hasWav(join(devVoice, 'dataset')) || hasWav(join(devVoice, 'ref')))
      )
    }
  }
  return false
}

export function isAssetInstalled(base: string, def: Def, opts?: AssetCheckOptions): boolean {
  if (def.id === 'f5-jarvis-voice') return isF5Installed(base, opts)
  const dir = modelsDir(base)
  if (def.files) {
    return def.files.every((f) => isFileValid(join(dir, f.dest)))
  }
  if (def.localFiles) {
    return def.localFiles.every((f) => {
      const dest = join(dir, f.dest)
      if (!isFileValid(dest)) return false
      const src = opts?.resolveBundled?.(f.from)
      if (!src) return true
      try {
        return statSync(dest).size === statSync(src).size
      } catch {
        return true
      }
    })
  }
  if (def.archive) {
    const target = join(dir, def.check)
    try {
      if (!existsSync(target)) return false
      const st = statSync(target)
      if (st.isDirectory()) return readdirSync(target).length > 0
      return st.size > 0
    } catch {
      return false
    }
  }
  return isFileValid(join(dir, def.check))
}

export function listAssets(base: string, opts?: AssetCheckOptions): ModelAsset[] {
  return CATALOG.map((d) => ({
    id: d.id,
    name: d.name,
    kind: d.kind,
    sizeMB: d.sizeMB,
    required: d.required,
    note: d.note,
    installed: isAssetInstalled(base, d, opts)
  }))
}

export function pathsFor(base: string) {
  const dir = modelsDir(base)
  const sub = (p: string) => join(dir, p)
  const firstDir = (parent: string, prefix: string) => {
    try {
      const n = readdirSync(parent).find((x) => x.startsWith(prefix) && statSync(join(parent, x)).isDirectory())
      return n ? join(parent, n) : ''
    } catch {
      return ''
    }
  }
  return {
    vad: sub('vad/silero_vad.onnx'),
    smartTurn: sub('vad/smart-turn-v3.2-cpu.onnx'),
    wakeDir: firstDir(sub('wake'), 'sherpa-onnx-streaming-zipformer-small-ru-vosk-int8'),
    gigaDir: sub('stt/sherpa-onnx-nemo-ctc-punct-giga-am-v3-russian-2025-12-16'),
    whisperDir: (kind: 'base' | 'small' | 'turbo') => sub(`stt/sherpa-onnx-whisper-${kind}`),
    parakeetDir: sub('stt/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8'),
    piperExe: sub('tts/piper/piper.exe'),
    voice: (id: string) => sub(`tts/voices/${id}.onnx`)
  }
}
