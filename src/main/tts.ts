import { spawn, ChildProcessWithoutNullStreams } from 'child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { readFile, rm } from 'fs/promises'
import { join, dirname } from 'path'
import type { F5Sidecar } from './f5'
import { resourcePath } from './paths'
import { preparePiperRuText } from './tts-ru'

/** Read default inference.length_scale from Piper's `<model>.json` sidecar so calibrated tempo is preserved. */
function readModelLengthScale(modelPath: string): number {
  try {
    const meta = JSON.parse(readFileSync(`${modelPath}.json`, 'utf8')) as { inference?: { length_scale?: unknown } }
    const val = meta.inference?.length_scale
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val
  } catch {}
  return 1
}

/** Piper needs the VC++ runtime; the app ships it in resources/native/vcrt for PCs without the redistributable. */
function piperEnv() {
  const vcrt = resourcePath('native', 'vcrt')
  if (!existsSync(vcrt)) return process.env
  const env: NodeJS.ProcessEnv = { ...process.env }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  env[pathKey] = `${env[pathKey] || ''};${vcrt}`
  return env
}

/**
 * Persistent Piper processes (one per voice). Piper in --json-input mode reads a JSON line per
 * utterance and writes the path of the generated wav to stdout, so the model is loaded only once.
 */
class PiperVoice {
  private proc: ChildProcessWithoutNullStreams | null = null
  private queue: { resolve: (p: string) => void; reject: (e: Error) => void }[] = []
  private buf = ''
  private outDir: string
  private baseLengthScale: number

  constructor(
    private exe: string,
    private model: string,
    tmpRoot: string,
    readonly id: string
  ) {
    this.outDir = join(tmpRoot, id)
    mkdirSync(this.outDir, { recursive: true })
    this.baseLengthScale = readModelLengthScale(model)
  }

  scaleFor(speed: number): number {
    return Math.min(2.2, Math.max(0.5, this.baseLengthScale / (speed || 1)))
  }

  private start() {
    const p = spawn(
      this.exe,
      ['--model', this.model, '--json-input', '--output_dir', this.outDir, '--sentence_silence', '0.25', '--quiet'],
      { cwd: dirname(this.exe), env: piperEnv(), windowsHide: true }
    )
    p.stdout.on('data', (d) => {
      if (this.proc !== p) return
      this.buf += d.toString()
      let i: number
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim()
        this.buf = this.buf.slice(i + 1)
        if (!line) continue
        const job = this.queue.shift()
        job?.resolve(line)
      }
    })
    p.stderr.on('data', (d) => {
      const msg = d.toString().trim()
      if (msg) console.warn(`[piper:${this.id}]`, msg)
    })
    p.on('error', (err) => {
      if (this.proc !== p) return
      this.proc = null
      this.buf = ''
      for (const j of this.queue.splice(0)) j.reject(err)
    })
    p.stdin.on('error', () => {
      // handled via exit/timeout
    })
    p.on('exit', () => {
      if (this.proc !== p) return
      this.proc = null
      this.buf = ''
      for (const j of this.queue.splice(0)) j.reject(new Error('piper exited'))
    })
    this.proc = p
  }

  synth(text: string, lengthScale: number): Promise<string> {
    if (!this.proc) this.start()
    return new Promise((resolve, reject) => {
      // Piper prints nothing for input it cannot speak; without a timeout the whole queue would stall forever.
      const timer = setTimeout(() => {
        const i = this.queue.findIndex((j) => j.resolve === done)
        if (i >= 0) this.queue.splice(i, 1)
        this.dispose()
        reject(new Error('piper timeout'))
      }, 15000)
      const done = (p: string) => {
        clearTimeout(timer)
        resolve(p)
      }
      this.queue.push({ resolve: done, reject: (e) => (clearTimeout(timer), reject(e)) })
      this.proc!.stdin.write(JSON.stringify({ text, length_scale: lengthScale }) + '\n')
    })
  }

  dispose() {
    try {
      this.proc?.kill()
    } catch {}
    this.proc = null
    this.buf = ''
    for (const j of this.queue.splice(0)) j.reject(new Error('piper disposed'))
  }
}

export class Tts {
  private voices = new Map<string, PiperVoice>()

  constructor(
    private paths: { piperExe: string; voice: (id: string) => string },
    private tmpRoot: string,
    private f5?: F5Sidecar
  ) {
    rmSync(tmpRoot, { recursive: true, force: true })
    mkdirSync(tmpRoot, { recursive: true })
  }

  isF5Voice(voiceId: string) {
    return voiceId.startsWith('f5:') || voiceId.startsWith('xtts:')
  }

  available(voiceId: string) {
    if (this.isF5Voice(voiceId)) return !!this.f5?.available()
    return existsSync(this.paths.piperExe) && existsSync(this.paths.voice(voiceId))
  }

  /** Synthesise one sentence → returns audio bytes (wav). */
  async synth(text: string, voiceId: string, speed = 1, lang: 'ru' | 'en' = 'ru'): Promise<Buffer> {
    if (this.isF5Voice(voiceId)) return this.f5!.synth(text, lang, speed)
    let v = this.voices.get(voiceId)
    if (!v) {
      v = new PiperVoice(this.paths.piperExe, this.paths.voice(voiceId), this.tmpRoot, voiceId)
      this.voices.set(voiceId, v)
    }
    const prepared = lang === 'ru' ? preparePiperRuText(text) : text
    const lengthScale = v.scaleFor(speed)
    const file = await v.synth(prepared, lengthScale)
    try {
      return await readFile(file)
    } finally {
      await rm(file, { force: true }).catch(() => {})
    }
  }

  warm(voiceId: string) {
    if (this.isF5Voice(voiceId)) {
      if (this.available(voiceId)) void this.f5!.ensure().catch(() => {})
      return
    }
    if (this.available(voiceId)) void this.synth('ok', voiceId, 1, voiceId.startsWith('ru_') ? 'ru' : 'en').catch(() => {})
  }

  dispose() {
    for (const v of this.voices.values()) v.dispose()
    this.voices.clear()
  }
}

const MAX_SENTENCE_CHUNK = 180

function splitLongSentence(sentence: string): string[] {
  if (sentence.length <= MAX_SENTENCE_CHUNK) return [sentence]
  const clauses = sentence.match(/[^,;:—]+[,;:—]*\s*/g) || [sentence]
  const out: string[] = []
  let cur = ''
  for (const c of clauses) {
    if (cur && cur.length + c.length > MAX_SENTENCE_CHUNK && cur.length >= 40) {
      out.push(cur.trim())
      cur = c
    } else {
      cur += c
    }
  }
  if (cur.trim()) {
    if (out.length && cur.trim().length < 30) out[out.length - 1] += ' ' + cur.trim()
    else out.push(cur.trim())
  }
  return out
}

/** Split text into speakable sentences (and long sentences at clause pauses) so playback streams without gaps. */
export function splitSentences(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  // Keep dots followed by a digit (decimals/versions like 3.14, 1.7.4) inside the sentence.
  const parts = clean.match(/(?:[^.!?…]|(?<=\d)\.(?=\d))+[.!?…]*\s*/g) || [clean]
  const merged: string[] = []
  let cur = ''
  for (const p of parts) {
    cur += p
    if (cur.length >= 24) {
      merged.push(cur.trim())
      cur = ''
    }
  }
  if (cur.trim()) {
    if (merged.length && cur.length < 24) merged[merged.length - 1] += ' ' + cur.trim()
    else merged.push(cur.trim())
  }
  return merged.flatMap(splitLongSentence)
}

/** Strip everything a speech engine should not read: markdown, URLs, emoji, code, newlines. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[`*_#>~|\[\]{}<>\\]/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function detectLang(text: string): 'ru' | 'en' {
  const cyr = (text.match(/[а-яё]/gi) || []).length
  const lat = (text.match(/[a-z]/gi) || []).length
  return cyr >= lat ? 'ru' : 'en'
}
