import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, renameSync, statSync } from 'fs'
import { createHash } from 'crypto'
import { join, dirname } from 'path'
import { spawn } from 'child_process'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { app, net } from 'electron'
import type { ModelAsset, SetupProgress } from '../shared/types'
import {
  CATALOG,
  F5_MODEL_BYTES,
  F5_MODEL_SHA256,
  F5_MODEL_URL,
  isAssetInstalled,
  isF5Installed as isF5InstalledPure,
  isFileValid,
  listAssets as listAssetsPure,
  modelsDir,
  pathsFor
} from './assets-check'

export { CATALOG, F5_MODEL_BYTES, F5_MODEL_SHA256, F5_MODEL_URL, isAssetInstalled, isFileValid, modelsDir, pathsFor }

export interface InstallAssetOptions {
  pythonPath?: string
  allowPythonInstall?: boolean
}

const isPackaged = () => Boolean(app?.isPackaged)

function resolveBundledVoice(rel: string): string | null {
  const roots = isPackaged()
    ? [process.resourcesPath].filter(Boolean)
    : [process.resourcesPath, join(__dirname, '..', '..'), process.cwd()].filter(Boolean)
  for (const root of roots as string[]) {
    const cand = join(root, rel)
    if (existsSync(cand)) return cand
  }
  return null
}

function checkOpts() {
  return { packaged: isPackaged(), resolveBundled: resolveBundledVoice }
}

export function isF5Installed(base: string): boolean {
  return isF5InstalledPure(base, checkOpts())
}

export function listAssets(base: string): ModelAsset[] {
  return listAssetsPure(base, checkOpts())
}

async function download(url: string, dest: string, onProgress: (received: number, total: number) => void) {
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = dest + '.part'
  // Electron's network stack honours the system proxy (plain Node fetch is fallback for CLI scripts)
  const fetchFn = net?.fetch ? net.fetch.bind(net) : globalThis.fetch
  const res = await fetchFn(url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
  const total = Number(res.headers.get('content-length') || 0)
  let received = 0
  const src = Readable.fromWeb(res.body as any)
  src.on('data', (c: Buffer) => {
    received += c.length
    onProgress(received, total)
  })
  await pipeline(src, createWriteStream(tmp))
  renameSync(tmp, dest)
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex').toUpperCase()))
    stream.on('error', reject)
  })
}

async function installF5Voice(base: string, onProgress: (p: SetupProgress) => void, opts?: InstallAssetOptions): Promise<void> {
  const script = resolveBundledVoice('voice/install-f5.ps1')
  if (!script) throw new Error('Bundled installer missing: voice/install-f5.ps1')

  const ckptPath = join(base, 'clone', 'f5_ru', 'model_v2.safetensors')
  let haveValidCkpt = false
  if (existsSync(ckptPath)) {
    try {
      if (statSync(ckptPath).size === F5_MODEL_BYTES) {
        onProgress({ id: 'f5-jarvis-voice', phase: 'installing', received: 32, total: 100, detail: 'Проверка модели F5…' })
        const h = await sha256File(ckptPath)
        if (h === F5_MODEL_SHA256) {
          haveValidCkpt = true
          onProgress({ id: 'f5-jarvis-voice', phase: 'installing', received: 35, total: 100, detail: 'Модель F5 уже скачана — проверена' })
        }
      }
    } catch {}
  }
  if (!haveValidCkpt) {
    let lastEmit = 0
    await download(F5_MODEL_URL, ckptPath, (r, t) => {
      const now = Date.now()
      if (now - lastEmit < 250 && r < (t || F5_MODEL_BYTES)) return
      lastEmit = now
      const pct = Math.min(35, Math.round((35 * r) / Math.max(t || F5_MODEL_BYTES, 1)))
      onProgress({ id: 'f5-jarvis-voice', phase: 'downloading', received: pct, total: 100, detail: 'Загрузка F5-TTS v2 (1.26 ГБ)…' })
    })
    const gotHash = await sha256File(ckptPath)
    if (gotHash !== F5_MODEL_SHA256) {
      rmSync(ckptPath, { force: true })
      throw new Error(`F5 checkpoint SHA-256 mismatch (got ${gotHash.slice(0, 12)}…)`)
    }
    onProgress({ id: 'f5-jarvis-voice', phase: 'installing', received: 35, total: 100, detail: 'Модель F5 проверена' })
  }

  const psArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-DataDir', base, '-SkipPiper']
  if (opts?.pythonPath) psArgs.push('-PythonPath', opts.pythonPath)
  else if (opts?.allowPythonInstall) psArgs.push('-AllowPythonDownload')
  else psArgs.push('-NoPythonDownload')

  await new Promise<void>((resolve, reject) => {
    const p = spawn('powershell.exe', psArgs, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    })
    let buf = ''
    let tail = ''
    const handleLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed) return
      const m = /^@@STAGE\s+(\d+)\s*(.*)$/.exec(trimmed)
      if (m) {
        const pct = Math.min(99, Number(m[1]))
        onProgress({
          id: 'f5-jarvis-voice',
          phase: pct >= 36 ? 'installing' : 'downloading',
          received: pct,
          total: 100,
          detail: m[2] || undefined
        })
      } else {
        tail = (tail + '\n' + trimmed).slice(-1200)
      }
    }
    p.stdout.on('data', (d) => {
      buf += d.toString()
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, i))
        buf = buf.slice(i + 1)
      }
    })
    p.stderr.on('data', (d) => {
      const s = d.toString().trim()
      if (s) tail = (tail + '\n' + s).slice(-1200)
    })
    p.on('error', reject)
    p.on('close', (code) => {
      if (buf.trim()) handleLine(buf)
      if (code === 0) resolve()
      else {
        const msg = tail.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ')
        reject(new Error(`install-f5.ps1 exited ${code}${msg ? ': ' + msg : ''}`))
      }
    })
  })

  if (!isF5Installed(base)) {
    throw new Error('F5 installer finished, but required runtime files are missing')
  }
}

function extract(archive: string, outDir: string): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  return new Promise((resolve, reject) => {
    // Windows 10+ ships bsdtar which handles .tar.bz2 and .zip
    const tarExe = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe') : 'tar'
    const p = spawn(tarExe, ['-xf', archive, '-C', outDir], { windowsHide: true })
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${err}`))))
    p.on('error', reject)
  })
}

export async function installAsset(base: string, id: string, onProgress: (p: SetupProgress) => void, opts?: InstallAssetOptions) {
  const def = CATALOG.find((d) => d.id === id)
  if (!def) throw new Error('Unknown asset ' + id)
  if (isAssetInstalled(base, def, checkOpts())) {
    onProgress({ id, phase: 'skipped', received: 1, total: 1 })
    return
  }
  const dir = modelsDir(base)
  try {
    if (def.id === 'f5-jarvis-voice') {
      await installF5Voice(base, onProgress, opts)
    } else if (def.localFiles) {
      const total = def.localFiles.reduce((sum, f) => {
        const src = resolveBundledVoice(f.from)
        return sum + (src ? statSync(src).size : 0)
      }, 0)
      let done = 0
      for (const f of def.localFiles) {
        const src = resolveBundledVoice(f.from)
        if (!src) throw new Error(`Bundled asset missing: ${f.from}`)
        const srcSize = statSync(src).size
        const dest = join(dir, f.dest)
        if (isFileValid(dest) && statSync(dest).size === srcSize) {
          done += srcSize
          onProgress({ id, phase: 'installing', received: done, total: total || done })
          continue
        }
        mkdirSync(dirname(dest), { recursive: true })
        copyFileSync(src, dest)
        done += srcSize
        onProgress({ id, phase: 'installing', received: done, total: total || done })
      }
    } else if (def.files) {
      const sizes = def.files.map(() => 0)
      const totals = def.files.map(() => 0)
      const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
      for (let i = 0; i < def.files.length; i++) {
        const f = def.files[i]
        const dest = join(dir, f.dest)
        if (isFileValid(dest)) {
          const sz = statSync(dest).size
          sizes[i] = sz
          totals[i] = sz
          onProgress({ id, phase: 'downloading', received: sum(sizes), total: Math.max(sum(totals), def.sizeMB * 1024 * 1024 * 0.98) })
          continue
        }
        await download(f.url, dest, (r, t) => {
          sizes[i] = r
          totals[i] = t
          onProgress({ id, phase: 'downloading', received: sum(sizes), total: Math.max(sum(totals), def.sizeMB * 1024 * 1024 * 0.98) })
        })
      }
    } else if (def.archive) {
      const tmp = join(dir, '_downloads', `${id}.${def.archive.type === 'zip' ? 'zip' : 'tar.bz2'}`)
      await download(def.archive.url, tmp, (r, t) => onProgress({ id, phase: 'downloading', received: r, total: t }))
      onProgress({ id, phase: 'extracting', received: 1, total: 1 })
      await extract(tmp, join(dir, def.archive.into))
      rmSync(tmp, { force: true })
    }
    onProgress({ id, phase: 'done', received: 1, total: 1 })
  } catch (e: any) {
    onProgress({ id, phase: 'error', received: 0, total: 0, error: String(e?.message || e) })
    throw e
  }
}
