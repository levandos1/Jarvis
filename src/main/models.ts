import { copyFileSync, createWriteStream, existsSync, mkdirSync, rmSync, renameSync, statSync } from 'fs'
import { join, dirname } from 'path'
import { spawn, spawnSync } from 'child_process'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { app, net } from 'electron'
import type { ModelAsset, SetupProgress } from '../shared/types'
import { downloadResumable, formatTransferDetail, parsePep503Wheel } from './wheel-fetch'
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

function getFetchFn(): typeof fetch {
  return (net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch
}

function hasInstalledTorch(base: string): boolean {
  const py = join(base, 'clone', 'venv', 'Scripts', 'python.exe')
  if (!existsSync(py)) return false
  try {
    const res = spawnSync(py, ['-c', 'import torch, torchaudio'], { timeout: 15_000, windowsHide: true })
    return res.status === 0
  } catch {
    return false
  }
}

function detectTargetCudaChannel(): 'cu128' | 'cu124' | 'cpu' {
  try {
    const res = spawnSync('nvidia-smi', ['--query-gpu=compute_cap', '--format=csv,noheader'], {
      timeout: 5000,
      windowsHide: true,
      encoding: 'utf8'
    })
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      const cc = first ? Number.parseFloat(first) : 0
      if (Number.isFinite(cc) && cc >= 10.0) return 'cu128'
      if (Number.isFinite(cc) && cc > 0) return 'cu124'
    }
  } catch {}
  return 'cpu'
}

function detectTargetPyTag(base: string, pythonPath?: string): string {
  const candidates = [join(base, 'clone', 'venv', 'Scripts', 'python.exe'), pythonPath].filter(
    (p): p is string => Boolean(p && existsSync(p))
  )
  for (const py of candidates) {
    try {
      const res = spawnSync(
        py,
        [
          '-c',
          "import sys, platform; ok=(sys.version_info[0]==3 and 10<=sys.version_info[1]<=12 and platform.architecture()[0]=='64bit'); print(f'cp{sys.version_info[0]}{sys.version_info[1]}' if ok else '')"
        ],
        { timeout: 5000, windowsHide: true, encoding: 'utf8' }
      )
      const tag = (res.stdout || '').trim()
      if (res.status === 0 && /^cp3(10|11|12)$/.test(tag)) return tag
    } catch {}
  }
  return 'cp311'
}

async function prefetchTorchWheels(
  base: string,
  opts: InstallAssetOptions | undefined,
  onProgress: (p: SetupProgress) => void
): Promise<boolean> {
  if (hasInstalledTorch(base)) {
    onProgress({ id: 'f5-jarvis-voice', phase: 'installing', received: 72, total: 100, detail: 'PyTorch уже установлен' })
    return true
  }
  const channel = detectTargetCudaChannel()
  const pyTag = detectTargetPyTag(base, opts?.pythonPath)
  const version = channel === 'cu124' ? '2.6.0' : '2.7.1'
  const fetchFn = getFetchFn()

  onProgress({ id: 'f5-jarvis-voice', phase: 'downloading', received: 25, total: 100, detail: `Подготовка загрузки PyTorch (${channel})…` })

  const resolveWheel = async (pkgName: 'torch' | 'torchaudio') => {
    const indexUrl = `https://download.pytorch.org/whl/${channel}/${pkgName}/`
    const res = await fetchFn(indexUrl, { redirect: 'follow' })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${indexUrl}`)
    const html = await res.text()
    return parsePep503Wheel(html, indexUrl, pkgName, version, channel, pyTag)
  }

  let torchWheel
  let audioWheel
  try {
    ;[torchWheel, audioWheel] = await Promise.all([resolveWheel('torch'), resolveWheel('torchaudio')])
  } catch (e) {
    console.warn('[f5] PEP 503 wheel index lookup failed, falling back to uv:', e)
    return false
  }
  if (!torchWheel || !audioWheel) {
    console.warn(`[f5] Could not find ${channel}/${pyTag} wheels in PyTorch index, falling back to uv`)
    return false
  }

  const wheelDir = join(base, 'clone', '.wheels')
  mkdirSync(wheelDir, { recursive: true })

  await downloadResumable({
    url: torchWheel.url,
    dest: join(wheelDir, torchWheel.filename),
    expectedSha256: torchWheel.sha256,
    concurrency: 6,
    fetchFn,
    onProgress: (p) => {
      const ratio = p.total > 0 ? p.received / p.total : 0
      const pct = Math.min(70, Math.max(25, Math.round(25 + 45 * ratio)))
      onProgress({
        id: 'f5-jarvis-voice',
        phase: 'downloading',
        received: pct,
        total: 100,
        detail: formatTransferDetail(`PyTorch (${channel})`, p.received, p.total, p.bytesPerSec)
      })
    }
  })

  await downloadResumable({
    url: audioWheel.url,
    dest: join(wheelDir, audioWheel.filename),
    expectedSha256: audioWheel.sha256,
    concurrency: 6,
    fetchFn,
    onProgress: (p) => {
      const ratio = p.total > 0 ? p.received / p.total : 0
      const pct = Math.min(72, Math.max(70, Math.round(70 + 2 * ratio)))
      onProgress({
        id: 'f5-jarvis-voice',
        phase: 'downloading',
        received: pct,
        total: 100,
        detail: formatTransferDetail(`torchaudio (${channel})`, p.received, p.total, p.bytesPerSec)
      })
    }
  })

  onProgress({ id: 'f5-jarvis-voice', phase: 'installing', received: 72, total: 100, detail: `PyTorch (${channel}) загружен и проверен` })
  return true
}

async function installF5Voice(base: string, onProgress: (p: SetupProgress) => void, opts?: InstallAssetOptions): Promise<void> {
  const script = resolveBundledVoice('voice/install-f5.ps1')
  if (!script) throw new Error('Bundled installer missing: voice/install-f5.ps1')

  const fetchFn = getFetchFn()
  let floorPct = 0

  const ckptPath = join(base, 'clone', 'f5_ru', 'model_v2.safetensors')
  const ckptRes = await downloadResumable({
    url: F5_MODEL_URL,
    dest: ckptPath,
    expectedSha256: F5_MODEL_SHA256,
    expectedBytes: F5_MODEL_BYTES,
    concurrency: 6,
    fetchFn,
    onProgress: (p) => {
      const ratio = p.total > 0 ? p.received / p.total : p.received / F5_MODEL_BYTES
      const pct = Math.min(25, Math.round(25 * Math.min(1, ratio)))
      floorPct = Math.max(floorPct, pct)
      onProgress({
        id: 'f5-jarvis-voice',
        phase: 'downloading',
        received: pct,
        total: 100,
        detail: formatTransferDetail('F5-TTS v2', p.received, p.total || F5_MODEL_BYTES, p.bytesPerSec)
      })
    }
  })
  floorPct = Math.max(floorPct, 25)
  onProgress({
    id: 'f5-jarvis-voice',
    phase: 'installing',
    received: 25,
    total: 100,
    detail: ckptRes.skipped ? 'Модель F5 уже скачана — проверена' : 'Модель F5 проверена'
  })

  const torchReady = await prefetchTorchWheels(base, opts, (p) => {
    floorPct = Math.max(floorPct, p.received)
    onProgress(p)
  })
  if (torchReady) floorPct = Math.max(floorPct, 72)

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
        const pct = Math.min(99, Math.max(floorPct, Number(m[1])))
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
