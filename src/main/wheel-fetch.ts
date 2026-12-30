import { createHash } from 'crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { open } from 'fs/promises'
import { dirname } from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'

export interface Pep503Wheel {
  url: string
  filename: string
  sha256?: string
}

interface ResumeMeta {
  url: string
  total: number
  chunkSize: number
  sha256?: string
  completed: number[]
}

export interface DownloadProgress {
  received: number
  total: number
  bytesPerSec: number
}

export interface DownloadResumableOptions {
  url: string
  dest: string
  expectedSha256?: string
  expectedBytes?: number
  concurrency?: number
  chunkSize?: number
  maxChunkRetries?: number
  stallTimeoutMs?: number
  fetchFn?: typeof fetch
  onProgress?: (p: DownloadProgress) => void
}

const DEFAULT_CONCURRENCY = 6
const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024 // 16 MB
const DEFAULT_MAX_RETRIES = 4
const DEFAULT_STALL_TIMEOUT_MS = 45_000

/**
 * Parse a PEP 503 Simple HTML index and locate the matching Windows x64 wheel URL & SHA-256.
 * Always returns the PEP 427 filename with literal `+` (never `%2B`).
 */
export function parsePep503Wheel(
  html: string,
  indexUrl: string,
  pkgName: string,
  version: string,
  channel: string,
  pyTag: string
): Pep503Wheel | null {
  const expected = `${pkgName}-${version}+${channel}-${pyTag}-${pyTag}-win_amd64.whl`.toLowerCase()
  const anchorRe = /<a\s+[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRe.exec(html)) !== null) {
    const rawHref = match[1].trim()
    const linkText = match[2].trim()
    const hashIdx = rawHref.indexOf('#')
    const urlNoFrag = hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref
    const frag = hashIdx >= 0 ? rawHref.slice(hashIdx + 1) : ''

    let resolved: URL
    try {
      resolved = new URL(urlNoFrag, indexUrl)
    } catch {
      continue
    }

    const rawBase = resolved.pathname.split('/').pop() || ''
    let decodedBase = rawBase
    try {
      decodedBase = decodeURIComponent(rawBase)
    } catch {}

    const baseLower = decodedBase.toLowerCase()
    const textLower = linkText.toLowerCase()
    if (baseLower !== expected && textLower !== expected) continue

    const shaMatch = /(?:^|&)sha256=([0-9a-fA-F]{64})(?:&|$)/.exec(frag)
    return {
      url: resolved.toString(),
      filename: `${pkgName}-${version}+${channel}-${pyTag}-${pyTag}-win_amd64.whl`,
      sha256: shaMatch ? shaMatch[1].toUpperCase() : undefined
    }
  }
  return null
}

function fmtMb(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024)
  return mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1)
}

export function formatTransferDetail(label: string, received: number, total: number, bytesPerSec: number): string {
  const sizePart = total > 0 ? `${fmtMb(received)} / ${fmtMb(total)} МБ` : `${fmtMb(received)} МБ`
  if (bytesPerSec > 0) {
    const speedMb = bytesPerSec / (1024 * 1024)
    const speedPart = speedMb >= 10 ? `${Math.round(speedMb)} МБ/с` : `${speedMb.toFixed(1)} МБ/с`
    return `${label}: ${sizePart} · ${speedPart}`
  }
  return `${label}: ${sizePart}`
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex').toUpperCase()))
    stream.on('error', reject)
  })
}

function saveMetaAtomic(metaPath: string, meta: ResumeMeta): void {
  const tmp = metaPath + '.tmp'
  writeFileSync(tmp, JSON.stringify(meta), 'utf8')
  renameSync(tmp, metaPath)
}

function loadMetaSafe(metaPath: string): ResumeMeta | null {
  try {
    if (!existsSync(metaPath)) return null
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<ResumeMeta>
    if (
      typeof parsed?.total !== 'number' ||
      typeof parsed?.chunkSize !== 'number' ||
      typeof parsed?.url !== 'string' ||
      !Array.isArray(parsed?.completed)
    ) {
      return null
    }
    return {
      url: parsed.url,
      total: parsed.total,
      chunkSize: parsed.chunkSize,
      sha256: typeof parsed.sha256 === 'string' ? parsed.sha256.toUpperCase() : undefined,
      completed: parsed.completed.filter((x): x is number => Number.isInteger(x) && x >= 0)
    }
  } catch {
    return null
  }
}

function createSpeedMeter(windowMs = 4000) {
  const samples: { at: number; bytes: number }[] = []
  return {
    record(delta: number, now = Date.now()) {
      if (delta <= 0) return
      samples.push({ at: now, bytes: delta })
      const cutoff = now - windowMs
      while (samples.length > 0 && samples[0].at < cutoff) samples.shift()
    },
    rate(now = Date.now()): number {
      const cutoff = now - windowMs
      while (samples.length > 0 && samples[0].at < cutoff) samples.shift()
      if (!samples.length) return 0
      const bytes = samples.reduce((sum, s) => sum + s.bytes, 0)
      const spanMs = Math.max(250, now - samples[0].at)
      return (bytes * 1000) / spanMs
    }
  }
}

async function readChunkWithStallTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stallTimeoutMs: number,
  ac: AbortController
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort()
          reject(new Error(`Stalled for ${stallTimeoutMs}ms`))
        }, stallTimeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function downloadSingleStream(
  url: string,
  dest: string,
  expectedSha256: string | undefined,
  expectedBytes: number | undefined,
  maxRetries: number,
  stallTimeoutMs: number,
  fetchFn: typeof fetch,
  onProgress?: (p: DownloadProgress) => void
): Promise<{ path: string; skipped: boolean; bytes: number }> {
  const partPath = dest + '.part'
  let lastErr: unknown
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const ac = new AbortController()
    let stallTimer: NodeJS.Timeout | null = null
    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => ac.abort(new Error(`Stall timeout after ${stallTimeoutMs}ms`)), stallTimeoutMs)
    }
    try {
      resetStall()
      const res = await fetchFn(url, { redirect: 'follow', signal: ac.signal })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
      const total = Number(res.headers.get('content-length') || expectedBytes || 0)
      let received = 0
      let lastEmit = 0
      const meter = createSpeedMeter()
      const src = Readable.fromWeb(res.body as any)
      src.on('data', (c: Buffer) => {
        resetStall()
        received += c.length
        meter.record(c.length)
        const now = Date.now()
        if (now - lastEmit >= 300 || (total > 0 && received >= total)) {
          lastEmit = now
          onProgress?.({ received, total, bytesPerSec: meter.rate(now) })
        }
      })
      await pipeline(src, createWriteStream(partPath))
      if (stallTimer) clearTimeout(stallTimer)
      if (expectedBytes && statSync(partPath).size !== expectedBytes) {
        throw new Error(`Size mismatch: expected ${expectedBytes}, got ${statSync(partPath).size}`)
      }
      if (expectedSha256) {
        const got = await sha256File(partPath)
        if (got !== expectedSha256.toUpperCase()) {
          rmSync(partPath, { force: true })
          throw new Error(`SHA-256 mismatch (got ${got.slice(0, 12)}…)`)
        }
      }
      renameSync(partPath, dest)
      return { path: dest, skipped: false, bytes: statSync(dest).size }
    } catch (e) {
      if (stallTimer) clearTimeout(stallTimer)
      lastErr = e
      rmSync(partPath, { force: true })
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)))
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/**
 * Resumable parallel HTTP Range downloader with chunk metadata persistence and SHA-256 verification.
 */
export async function downloadResumable(opts: DownloadResumableOptions): Promise<{ path: string; skipped: boolean; bytes: number }> {
  const {
    url,
    dest,
    expectedBytes,
    concurrency = DEFAULT_CONCURRENCY,
    chunkSize = DEFAULT_CHUNK_SIZE,
    maxChunkRetries = DEFAULT_MAX_RETRIES,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    fetchFn = globalThis.fetch,
    onProgress
  } = opts
  const expectedSha256 = opts.expectedSha256?.toUpperCase()

  mkdirSync(dirname(dest), { recursive: true })

  // Skip when an already-verified file is present.
  if (existsSync(dest)) {
    try {
      const sz = statSync(dest).size
      if (expectedSha256) {
        if ((!expectedBytes || sz === expectedBytes) && (await sha256File(dest)) === expectedSha256) {
          return { path: dest, skipped: true, bytes: sz }
        }
        rmSync(dest, { force: true })
      } else if (expectedBytes && sz === expectedBytes) {
        return { path: dest, skipped: true, bytes: sz }
      }
    } catch {}
  }

  // Probe HTTP Range support and total length.
  let supportsRange = false
  let total = expectedBytes ?? 0
  try {
    const probe = await fetchFn(url, {
      headers: { Range: 'bytes=0-0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.min(stallTimeoutMs, 15_000))
    })
    const contentRange = probe.headers.get('content-range') || ''
    if (probe.status === 206) {
      const m = /^bytes\s+0-0\/(\d+)$/i.exec(contentRange.trim())
      if (m) {
        total = Number(m[1])
        supportsRange = total > 0
      }
    } else if (probe.ok && !probe.headers.get('content-encoding')) {
      const cl = Number(probe.headers.get('content-length') || 0)
      if (cl > 0) total = cl
    }
    await probe.body?.cancel?.().catch(() => {})
  } catch {}

  if (!supportsRange || total <= chunkSize) {
    return downloadSingleStream(url, dest, expectedSha256, expectedBytes || (total > 0 ? total : undefined), 3, stallTimeoutMs, fetchFn, onProgress)
  }

  const partPath = dest + '.part'
  const metaPath = dest + '.meta.json'
  const chunkCount = Math.ceil(total / chunkSize)
  const chunkLen = (idx: number) => {
    const start = idx * chunkSize
    return Math.min(total - 1, start + chunkSize - 1) - start + 1
  }

  const existingMeta = existsSync(partPath) ? loadMetaSafe(metaPath) : null
  const canResume = Boolean(
    existingMeta &&
      existingMeta.total === total &&
      existingMeta.chunkSize === chunkSize &&
      (expectedSha256 ? existingMeta.sha256 === expectedSha256 : existingMeta.url === url)
  )

  const completedSet = new Set<number>(
    canResume ? existingMeta!.completed.filter((i) => i >= 0 && i < chunkCount) : []
  )
  let completedBytes = 0
  for (const idx of completedSet) completedBytes += chunkLen(idx)
  let inFlightBytes = 0

  const pending: number[] = []
  for (let i = 0; i < chunkCount; i++) {
    if (!completedSet.has(i)) pending.push(i)
  }

  const meter = createSpeedMeter()
  let lastEmit = 0
  const emitProgress = (force = false) => {
    if (!onProgress) return
    const now = Date.now()
    if (!force && now - lastEmit < 300) return
    lastEmit = now
    const received = Math.min(total, completedBytes + inFlightBytes)
    onProgress({ received, total, bytesPerSec: meter.rate(now) })
  }

  emitProgress(true)

  const fh = await open(partPath, canResume ? 'r+' : 'w+')
  let abortedErr: Error | null = null
  try {
    let cursor = 0
    const worker = async () => {
      while (!abortedErr) {
        const idx = pending[cursor++]
        if (idx === undefined) return
        const start = idx * chunkSize
        const end = Math.min(total - 1, start + chunkSize - 1)
        const expectedLen = end - start + 1

        let chunkOk = false
        let lastChunkErr: unknown
        for (let attempt = 1; attempt <= maxChunkRetries; attempt++) {
          if (abortedErr) return
          const ac = new AbortController()
          let written = 0
          const connectTimer = setTimeout(() => ac.abort(new Error(`chunk ${idx} connect timeout`)), stallTimeoutMs)
          try {
            const res = await fetchFn(url, {
              headers: { Range: `bytes=${start}-${end}` },
              redirect: 'follow',
              signal: ac.signal
            })
            clearTimeout(connectTimer)
            if (res.status !== 206 || !res.body) {
              await res.body?.cancel?.().catch(() => {})
              throw new Error(`Chunk ${idx}: expected HTTP 206, got ${res.status}`)
            }
            const reader = (res.body as ReadableStream<Uint8Array>).getReader()
            try {
              for (;;) {
                const { done, value } = await readChunkWithStallTimeout(reader, stallTimeoutMs, ac)
                if (done) break
                if (!value || value.byteLength === 0) continue
                const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
                let offset = 0
                while (offset < buf.length) {
                  const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, start + written + offset)
                  if (bytesWritten <= 0) throw new Error(`Chunk ${idx}: short write stalled`)
                  offset += bytesWritten
                }
                written += buf.length
                inFlightBytes += buf.length
                meter.record(buf.length)
                emitProgress()
              }
            } finally {
              await reader.cancel().catch(() => {})
            }
            if (written !== expectedLen) {
              throw new Error(`Chunk ${idx}: expected ${expectedLen} bytes, got ${written}`)
            }
            const nextCompleted = [...completedSet, idx].sort((a, b) => a - b)
            saveMetaAtomic(metaPath, {
              url,
              total,
              chunkSize,
              sha256: expectedSha256,
              completed: nextCompleted
            })
            inFlightBytes = Math.max(0, inFlightBytes - written)
            completedBytes += expectedLen
            completedSet.add(idx)
            emitProgress(true)
            chunkOk = true
            break
          } catch (e) {
            clearTimeout(connectTimer)
            inFlightBytes = Math.max(0, inFlightBytes - written)
            lastChunkErr = e
            if (attempt < maxChunkRetries && !abortedErr) {
              await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)))
            }
          }
        }
        if (!chunkOk) {
          abortedErr = lastChunkErr instanceof Error ? lastChunkErr : new Error(String(lastChunkErr))
          return
        }
      }
    }

    const workers: Promise<void>[] = []
    const count = Math.max(1, Math.min(concurrency, pending.length))
    for (let i = 0; i < count; i++) workers.push(worker())
    await Promise.all(workers)
  } finally {
    await fh.close()
  }

  if (abortedErr) throw abortedErr

  const finalSize = statSync(partPath).size
  if (finalSize !== total) {
    rmSync(partPath, { force: true })
    rmSync(metaPath, { force: true })
    throw new Error(`Final file size mismatch: expected ${total}, got ${finalSize}`)
  }
  if (expectedSha256) {
    const gotHash = await sha256File(partPath)
    if (gotHash !== expectedSha256) {
      rmSync(partPath, { force: true })
      rmSync(metaPath, { force: true })
      throw new Error(`SHA-256 mismatch (got ${gotHash.slice(0, 12)}…)`)
    }
  }
  renameSync(partPath, dest)
  rmSync(metaPath, { force: true })
  emitProgress(true)
  return { path: dest, skipped: false, bytes: total }
}
