import { spawn, ChildProcessWithoutNullStreams } from 'child_process'
import { createInterface } from 'readline'
import { resourcePath } from './paths'

export interface WinWindow {
  hwnd: number
  title: string
  process: string
  x: number
  y: number
  w: number
  h: number
  focused: boolean
  minimized: boolean
}
export interface UiaElement {
  id: string
  type: string
  name: string
  auto: string
  x: number
  y: number
  w: number
  h: number
  enabled: boolean
  value?: string
  depth?: number
}
export interface OcrWord {
  t: string
  x: number
  y: number
  w: number
  h: number
}
export interface OcrLine {
  text: string
  x: number
  y: number
  w: number
  h: number
  words: OcrWord[]
}
export interface OcrResult {
  lang: string
  text: string
  lines: OcrLine[]
}

/** jarvis-native.exe (C#, .NET Framework 4.8 — part of Windows): the computer-use engine. */
export const nativePath = () => resourcePath('native', 'jarvis-native.exe')

/** Persistent helper process exposing mouse/keyboard/UIA/OCR/screenshot and window-state primitives (JSON lines). */
export class WinBridge {
  private proc: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private seq = 0
  private ready: Promise<void> | null = null
  private idleTimer: NodeJS.Timeout | null = null
  constructor(private idleMs = 90_000) {}

  private start() {
    if (this.ready) return this.ready
    this.ready = new Promise<void>((resolve, reject) => {
      const p = spawn(nativePath(), [], { windowsHide: true })
      this.proc = p
      const startTimer = setTimeout(() => {
        if (settled) return
        settled = true
        if (this.proc === p) {
          this.proc = null
          this.ready = null
        }
        try { p.kill() } catch {}
        reject(new Error('bridge start timeout'))
      }, 20000)
      let settled = false
      const rl = createInterface({ input: p.stdout })
      rl.on('line', (line) => {
        let m: any
        try {
          m = JSON.parse(line)
        } catch {
          return
        }
        if (m.id === 0) {
          if (!settled) {
            settled = true
            clearTimeout(startTimer)
            resolve()
          }
          return
        }
        const job = this.pending.get(m.id)
        if (!job) return
        clearTimeout(job.timer)
        this.pending.delete(m.id)
        m.ok ? job.resolve(m.result) : job.reject(new Error(m.error))
      })
      p.stdin.on('error', () => {})
      p.on('error', (err) => {
        clearTimeout(startTimer)
        if (!settled) {
          settled = true
          reject(err instanceof Error ? err : new Error(String(err)))
        }
        if (this.proc === p) {
          this.proc = null
          this.ready = null
          for (const j of this.pending.values()) {
            clearTimeout(j.timer)
            j.reject(new Error('bridge error: ' + String(err)))
          }
          this.pending.clear()
        }
      })
      p.stderr.on('data', (d) => console.warn('[bridge]', d.toString().trim()))
      p.on('exit', () => {
        clearTimeout(startTimer)
        rl.close()
        if (!settled) {
          settled = true
          reject(new Error('bridge exited during startup'))
        }
        if (this.proc === p) {
          this.proc = null
          this.ready = null
          for (const j of this.pending.values()) {
            clearTimeout(j.timer)
            j.reject(new Error('bridge exited'))
          }
          this.pending.clear()
        }
      })
    })
    return this.ready
  }

  private armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (!this.idleMs) return
    this.idleTimer = setTimeout(() => {
      if (this.pending.size) return this.armIdle()
      this.dispose()
    }, this.idleMs)
  }

  async call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 20000): Promise<T> {
    this.armIdle()
    await this.start()
    const proc = this.proc
    if (!proc) throw new Error('bridge not running')
    return new Promise<T>((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`bridge ${cmd} timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        proc.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n')
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  warm() {
    void this.start().catch(() => {})
  }

  dispose() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    const proc = this.proc
    this.proc = null
    this.ready = null
    for (const j of this.pending.values()) {
      clearTimeout(j.timer)
      j.reject(new Error('bridge disposed'))
    }
    this.pending.clear()
    try {
      proc?.kill()
    } catch {}
  }
}
