import { app } from 'electron'
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, type WriteStream } from 'fs'
import { join } from 'path'

/** Tees console output into %APPDATA%\Jarvis\logs\jarvis.log (rotated at 2 MB) so problems can be diagnosed after the fact. */
let file = ''
let oldFile = ''
let stream: WriteStream | null = null
let approxSize = 0
let rotating = false
const pendingLines: string[] = []
const MAX_PENDING_LINES = 500

export function logDir() {
  return join(app.getPath('userData'), 'logs')
}

function safeJson(a: unknown): string {
  const seen = new WeakSet<object>()
  try {
    return JSON.stringify(a, (_k, v) => {
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]'
        seen.add(v)
      }
      return v
    })
  } catch {
    return String(a)
  }
}

function openStream() {
  stream = createWriteStream(file, { flags: 'a', encoding: 'utf8' })
  stream.on('error', () => {})
  while (pendingLines.length > 0 && stream) {
    const line = pendingLines.shift()!
    stream.write(line)
    approxSize += Buffer.byteLength(line)
  }
}

function maybeRotate(extraBytes: number) {
  approxSize += extraBytes
  if (rotating || approxSize <= 2_000_000) return
  rotating = true
  try {
    const prev = stream
    stream = null
    const finish = () => {
      try {
        if (existsSync(file)) renameSync(file, oldFile)
      } catch {}
      approxSize = 0
      openStream()
      rotating = false
    }
    if (prev) {
      if (prev.closed) finish()
      else {
        prev.once('close', finish)
        prev.end()
      }
    } else finish()
  } catch {
    rotating = false
    if (!stream) openStream()
  }
}

export function initLogging() {
  const dir = logDir()
  mkdirSync(dir, { recursive: true })
  file = join(dir, 'jarvis.log')
  oldFile = join(dir, 'jarvis.old.log')
  try {
    if (existsSync(file)) {
      const sz = statSync(file).size
      if (sz > 2_000_000) {
        renameSync(file, oldFile)
        approxSize = 0
      } else {
        approxSize = sz
      }
    }
  } catch {}
  openStream()
  const write = (level: string, args: unknown[]) => {
    try {
      const msg = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : safeJson(a))).join(' ')
      const line = `${new Date().toISOString()} ${level} ${msg}\n`
      if (stream && !rotating) {
        stream.write(line)
        maybeRotate(Buffer.byteLength(line))
      } else if (pendingLines.length < MAX_PENDING_LINES) {
        pendingLines.push(line)
      }
    } catch {}
  }
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const orig = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      orig(...args)
      write(level.toUpperCase(), args)
    }
  }
  process.on('uncaughtException', (e) => write('FATAL', ['uncaughtException', e]))
  process.on('unhandledRejection', (e) => write('ERROR', ['unhandledRejection', e]))
  console.log(`--- Jarvis ${app.getVersion()} starting (electron ${process.versions.electron}, ${process.platform} ${process.arch})`)
}
