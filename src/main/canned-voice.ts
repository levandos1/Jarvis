import { existsSync, readFileSync } from 'fs'

export type CannedVoiceKind = 'loading' | 'vram_off' | 'vram_on'

export interface CannedVoiceEntry {
  file: string
  text: string
}

export interface CannedVoiceClip {
  wav: Buffer
  text: string
}

export const CANNED_VOICE_CATALOG: Record<CannedVoiceKind, CannedVoiceEntry[]> = {
  loading: [
    { file: 'loading_1.wav', text: 'Голосовой модуль ещё загружается, сэр. Пока отвечу текстом.' },
    { file: 'loading_2.wav', text: 'Секунду, сэр, прогреваю голос. Первый ответ выведу текстом.' },
    { file: 'loading_3.wav', text: 'Запускаю синтез речи, сэр. Пока отвечу в чате.' }
  ],
  vram_off: [
    { file: 'vram_off_1.wav', text: 'Видеопамять почти заполнена, сэр. Выключаю голос, чтобы не мешать — пока отвечу текстом.' },
    { file: 'vram_off_2.wav', text: 'Освобождаю видеопамять для приложения, сэр. Временно перехожу в текстовый режим.' }
  ],
  vram_on: [
    { file: 'vram_on_1.wav', text: 'Голосовой модуль снова в строю, сэр.' },
    { file: 'vram_on_2.wav', text: 'Голос загружен, сэр. Снова с вами.' }
  ]
}

/** Lazy in-memory cache of pre-baked Jarvis F5-TTS WAV phrases so status alerts work with zero GPU/VRAM usage. */
export class CannedVoiceLibrary {
  private cache = new Map<string, Buffer>()
  private lastIdx = new Map<CannedVoiceKind, number>()

  constructor(private resolver: (file: string) => string) {}

  pick(kind: CannedVoiceKind): CannedVoiceClip | null {
    const entries = CANNED_VOICE_CATALOG[kind]
    if (!entries?.length) return null
    const prev = this.lastIdx.get(kind) ?? -1
    const start = (prev + 1) % entries.length
    for (let i = 0; i < entries.length; i++) {
      const idx = (start + i) % entries.length
      const entry = entries[idx]
      const wav = this.load(entry.file)
      if (wav) {
        this.lastIdx.set(kind, idx)
        return { wav, text: entry.text }
      }
    }
    return null
  }

  private load(file: string): Buffer | null {
    const cached = this.cache.get(file)
    if (cached) return cached
    try {
      const fullPath = this.resolver(file)
      if (!existsSync(fullPath)) return null
      const buf = readFileSync(fullPath)
      if (buf.length < 44) return null
      this.cache.set(file, buf)
      return buf
    } catch {
      return null
    }
  }
}
