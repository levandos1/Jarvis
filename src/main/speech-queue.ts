import type { HighlightTarget } from '../shared/types'
import type { Tts } from './tts'
import type { F5Sidecar } from './f5'

export interface SpeechChunk {
  text: string
  lang: 'ru' | 'en'
  voice: string
  speed: number
  fx: boolean
  volume: number
  ok: boolean
  highlights: HighlightTarget[]
  clearHighlights: boolean
  epoch: number
  wav?: Promise<Buffer>
  done: () => void
}

export function wavMillis(wav: Buffer): number {
  try {
    const rate = wav.readUInt32LE(24)
    const byteRate = wav.readUInt32LE(28) || rate * 2
    let dataBytes = 0
    if (wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE') {
      let off = 12
      while (off + 8 <= wav.length) {
        const id = wav.toString('ascii', off, off + 4)
        const size = wav.readUInt32LE(off + 4)
        if (id === 'data') {
          dataBytes = size || wav.length - (off + 8)
          break
        }
        off += 8 + size + (size & 1)
      }
    }
    const bytes = dataBytes || wav.readUInt32LE(40) || Math.max(0, wav.length - 44)
    return byteRate > 0 ? Math.round((bytes / byteRate) * 1000) : 8000
  } catch {
    return 8000
  }
}

export interface SpeechQueueDeps {
  tts: Tts
  f5: F5Sidecar
  uid: () => string
  showVoiceLoading(lang: 'ru' | 'en'): void
  clearVoiceLoading(): void
  onSubtitle(text: string): void
  onShowHighlights(targets: HighlightTarget[]): void
  onClearHighlights(): void
  onSpoken(text: string): void
  onPlay(wav: Buffer, fx: boolean, volume: number): Promise<void>
  onMuteWait(id: string, ms: number): Promise<void>
  onDrainStart(): void
  onDrainEnd(spokeAny: boolean, interrupted: boolean): void
}

/**
 * Sentence-level streaming speech queue with single-chunk lookahead prefetch so playback
 * flows across long single-call texts and back-to-back jarvis_say calls without gaps.
 */
export class SpeechQueue {
  private queue: SpeechChunk[] = []
  private draining = false
  private playing = false
  private epoch = 0
  private highlightGen = 0

  constructor(private deps: SpeechQueueDeps) {}

  enqueue(
    sentences: string[],
    opts: { lang: 'ru' | 'en'; voice: string; speed: number; fx: boolean; volume: number; ok: boolean; highlights: HighlightTarget[] }
  ): Promise<void> {
    const epoch = this.epoch
    return new Promise<void>((resolve) => {
      for (let i = 0; i < sentences.length; i++) {
        this.queue.push({
          text: sentences[i],
          lang: opts.lang,
          voice: opts.voice,
          speed: opts.speed,
          fx: opts.fx,
          volume: opts.volume,
          ok: opts.ok,
          highlights: i === 0 ? opts.highlights : [],
          clearHighlights: i === sentences.length - 1 && opts.highlights.length > 0,
          epoch,
          done: i === sentences.length - 1 ? resolve : () => {}
        })
      }
      if (!this.draining) void this.drain()
      else if (this.playing) this.prefetchNext()
    })
  }

  cancel() {
    this.epoch++
    for (const c of this.queue.splice(0)) c.done()
  }

  private async synthChunk(chunk: SpeechChunk): Promise<Buffer> {
    if (this.deps.tts.isF5Voice(chunk.voice) && this.deps.f5.state !== 'ready') {
      this.deps.showVoiceLoading(chunk.lang)
      try {
        await this.deps.f5.ensure()
        this.deps.clearVoiceLoading()
      } catch (e) {
        this.deps.clearVoiceLoading()
        console.warn('[tts] cloned voice failed to start:', (e as Error).message)
        const fallback = chunk.lang === 'ru' ? 'ru_RU-jarvis-medium' : 'jarvis-high'
        if (this.deps.tts.available(fallback)) {
          return this.deps.tts.synth(chunk.text, fallback, chunk.speed, chunk.lang)
        }
        throw e
      }
    }
    return this.deps.tts.synth(chunk.text, chunk.voice, chunk.speed, chunk.lang)
  }

  private prefetchNext() {
    const next = this.queue[0]
    if (!next || !next.ok || next.wav || next.epoch !== this.epoch) return
    next.wav = this.synthChunk(next)
    next.wav.catch(() => {})
  }

  private async drain() {
    const startEpoch = this.epoch
    let lastEpoch = startEpoch
    let spokeAny = false
    this.draining = true
    this.deps.onDrainStart()
    try {
      while (this.queue.length > 0) {
        const cur = this.queue.shift()!
        if (cur.epoch !== this.epoch) {
          cur.done()
          continue
        }
        lastEpoch = cur.epoch
        try {
          if (cur.highlights.length) {
            this.highlightGen++
            this.deps.onShowHighlights(cur.highlights)
          }
          if (!cur.ok) {
            this.deps.onSpoken(cur.text)
            spokeAny = true
            this.deps.onSubtitle(cur.text)
            const ms = Math.min(6000, 700 + cur.text.length * 55)
            await this.deps.onMuteWait('mute-' + this.deps.uid(), ms)
          } else {
            const wav = await (cur.wav ?? this.synthChunk(cur))
            if (cur.epoch !== this.epoch) continue
            this.deps.onSpoken(cur.text)
            spokeAny = true
            this.playing = true
            this.prefetchNext()
            this.deps.onSubtitle(cur.text)
            let fallbackTimer: NodeJS.Timeout | null = null
            try {
              await Promise.race([
                this.deps.onPlay(wav, cur.fx, cur.volume),
                new Promise<void>((r) => {
                  fallbackTimer = setTimeout(r, wavMillis(wav) + 8000)
                })
              ])
            } finally {
              if (fallbackTimer) clearTimeout(fallbackTimer)
            }
            this.playing = false
          }
          if (cur.clearHighlights) {
            const gen = this.highlightGen
            setTimeout(() => {
              if (this.highlightGen === gen) this.deps.onClearHighlights()
            }, 500)
          }
        } catch (e) {
          this.playing = false
          console.error('[tts] failed', e)
        } finally {
          cur.done()
        }
      }
    } finally {
      this.playing = false
      this.draining = false
      this.deps.onDrainEnd(spokeAny, this.epoch !== lastEpoch)
    }
  }
}
