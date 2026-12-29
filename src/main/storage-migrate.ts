import { spawn, spawnSync } from 'child_process'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { pipeline } from 'stream/promises'
import type { StorageMode, StorageMoveProgress } from '../shared/types'
import { rewriteVenvConfig, validateMigrationTarget, writeStoragePointer } from './storage'

const TRANSIENT_TOP_LEVEL = new Set([
  'lockfile',
  'cache',
  'code cache',
  'gpucache',
  'dawngraphitecache',
  'dawnwebgpucache',
  'grshadercache',
  'shadercache',
  'blob_storage',
  'tmp',
  'dips',
  'dips-wal',
  'dips-shm',
  'shared dictionary',
  'storage-redirect.json'
])

const OPTIONAL_TOP_LEVEL = new Set([
  'local storage',
  'session storage',
  'network',
  'logs',
  'preferences',
  'local state',
  'declarative_performance_observer.db',
  'declarative_performance_observer.db-journal',
  'gpupersistentcache',
  'clone.log'
])

export function getDriveFreeBytes(targetPath: string): number {
  let cur = targetPath
  while (cur) {
    if (existsSync(cur)) {
      try {
        const st = statfsSync(cur)
        return Number(st.bavail) * Number(st.bsize)
      } catch {
        return -1
      }
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return -1
}

function sumDirBytes(dir: string, skipTopLevel: boolean): number {
  if (!existsSync(dir)) return 0
  let total = 0
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of entries) {
    if (skipTopLevel && TRANSIENT_TOP_LEVEL.has(name.toLowerCase())) continue
    const full = join(dir, name)
    try {
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      if (st.isFile()) total += st.size
      else if (st.isDirectory()) total += sumDirBytes(full, false)
    } catch {}
  }
  return total
}

export function measureDataDirBytes(dir: string): number {
  return sumDirBytes(dir, true)
}

export function testDirWritable(dir: string): boolean {
  let cur = dir
  while (cur && !existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  if (!cur || !existsSync(cur)) return false
  const probe = join(cur, `.jarvis-write-test-${process.pid}-${Date.now()}`)
  try {
    writeFileSync(probe, 'ok', 'utf8')
    unlinkSync(probe)
    return true
  } catch {
    return false
  }
}

async function copyFileStream(src: string, dst: string, onBytes: (delta: number) => void): Promise<void> {
  mkdirSync(dirname(dst), { recursive: true })
  const reader = createReadStream(src)
  reader.on('data', (chunk: Buffer | string) => {
    onBytes(typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length)
  })
  await pipeline(reader, createWriteStream(dst))
}

function copyTreeWithRobocopy(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true })
  const res = spawnSync(
    'robocopy.exe',
    [src, dst, '/E', '/COPY:DAT', '/SL', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'],
    { windowsHide: true }
  )
  // robocopy exit codes 0-7 indicate success; >= 8 indicates failure
  if (typeof res.status === 'number' && res.status >= 8) {
    throw new Error(`robocopy failed (exit ${res.status}) for ${src}`)
  }
}

async function copyDirRecursive(
  srcDir: string,
  dstDir: string,
  onBytes: (delta: number) => void,
  opts: { allowOptionalSkip: boolean; isCloneDir: boolean }
): Promise<void> {
  mkdirSync(dstDir, { recursive: true })
  let entries: string[]
  try {
    entries = readdirSync(srcDir)
  } catch (e) {
    if (opts.allowOptionalSkip) return
    throw e
  }
  for (const name of entries) {
    const src = join(srcDir, name)
    const dst = join(dstDir, name)
    let st
    try {
      st = lstatSync(src)
    } catch (e) {
      if (opts.allowOptionalSkip) continue
      throw e
    }
    if (opts.isCloneDir && name.toLowerCase() === '.python' && st.isDirectory() && process.platform === 'win32') {
      const approx = sumDirBytes(src, false)
      copyTreeWithRobocopy(src, dst)
      onBytes(approx)
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      await copyDirRecursive(src, dst, onBytes, { allowOptionalSkip: opts.allowOptionalSkip, isCloneDir: false })
    } else if (st.isFile()) {
      try {
        await copyFileStream(src, dst, onBytes)
      } catch (e) {
        if (opts.allowOptionalSkip) continue
        throw e
      }
    }
  }
}

export async function migrateStorageData(opts: {
  oldDir: string
  newDir: string
  exeDir: string
  defaultUserData: string
  onProgress?: (p: StorageMoveProgress) => void
}): Promise<{ mode: StorageMode; via: 'exe' | 'redirect' }> {
  const emit = (p: StorageMoveProgress) => opts.onProgress?.(p)
  emit({ phase: 'preparing', copiedBytes: 0, totalBytes: 0, detail: 'Проверка места и прав…' })

  const totalBytes = measureDataDirBytes(opts.oldDir)
  const freeBytes = getDriveFreeBytes(opts.newDir)
  const check = validateMigrationTarget(opts.oldDir, opts.newDir, totalBytes, freeBytes)
  if (!check.ok) {
    throw new Error(check.error)
  }
  if (!testDirWritable(opts.newDir)) {
    throw new Error('TARGET_NOT_WRITABLE')
  }

  const createdTargetDir = !existsSync(opts.newDir)
  mkdirSync(opts.newDir, { recursive: true })
  let copiedBytes = 0
  let lastEmit = 0
  const addBytes = (delta: number, label: string) => {
    copiedBytes += delta
    const now = Date.now()
    if (now - lastEmit >= 180 || copiedBytes >= totalBytes) {
      lastEmit = now
      emit({
        phase: 'copying',
        copiedBytes: Math.min(copiedBytes, Math.max(totalBytes, copiedBytes)),
        totalBytes,
        detail: label
      })
    }
  }

  try {
    if (existsSync(opts.oldDir)) {
      const topEntries = readdirSync(opts.oldDir)
      for (const name of topEntries) {
        const lower = name.toLowerCase()
        if (TRANSIENT_TOP_LEVEL.has(lower)) continue
        const src = join(opts.oldDir, name)
        const dst = join(opts.newDir, name)
        const st = lstatSync(src)
        if (st.isSymbolicLink()) continue
        const isOptional = OPTIONAL_TOP_LEVEL.has(lower)
        const label = `Копирование ${name}…`
        emit({ phase: 'copying', copiedBytes, totalBytes, detail: label })
        if (st.isDirectory()) {
          await copyDirRecursive(src, dst, (d) => addBytes(d, label), {
            allowOptionalSkip: isOptional,
            isCloneDir: lower === 'clone'
          })
        } else if (st.isFile()) {
          try {
            await copyFileStream(src, dst, (d) => addBytes(d, label))
          } catch (e) {
            if (!isOptional) throw e
          }
        }
      }
    }

    emit({ phase: 'verifying', copiedBytes: totalBytes, totalBytes, detail: 'Проверка перенесённых файлов…' })
    rewriteVenvConfig(opts.oldDir, opts.newDir)

    if (existsSync(join(opts.oldDir, 'settings.json')) && !existsSync(join(opts.newDir, 'settings.json'))) {
      throw new Error('VERIFY_MISSING_SETTINGS')
    }
    if (existsSync(join(opts.oldDir, 'models')) && !existsSync(join(opts.newDir, 'models'))) {
      throw new Error('VERIFY_MISSING_MODELS')
    }
    const newPy = join(opts.newDir, 'clone', 'venv', 'Scripts', 'python.exe')
    if (existsSync(newPy)) {
      const pyCheck = spawnSync(newPy, ['-c', 'import sys; print(sys.version)'], {
        timeout: 5000,
        windowsHide: true,
        encoding: 'utf8'
      })
      if (pyCheck.status !== 0) {
        throw new Error('VERIFY_PYTHON_FAILED')
      }
    }

    const pointer = writeStoragePointer(opts.exeDir, opts.defaultUserData, opts.newDir)
    emit({ phase: 'restarting', copiedBytes: totalBytes, totalBytes, detail: 'Перезапуск Jarvis…' })
    return pointer
  } catch (e: any) {
    if (createdTargetDir) {
      try {
        rmSync(opts.newDir, { recursive: true, force: true })
      } catch {}
    }
    emit({ phase: 'error', copiedBytes: 0, totalBytes, error: String(e?.message || e) })
    throw e
  }
}

export function spawnPostQuitCleanupAndRelaunch(opts: {
  pid: number
  oldDir: string
  exePath: string
  args?: string[]
  isPackaged: boolean
}): void {
  const esc = (s: string) => s.replace(/'/g, "''")
  const scriptPath = join(tmpdir(), `jarvis-move-cleanup-${process.pid}-${Date.now()}.ps1`)
  const argLine =
    opts.args && opts.args.length
      ? ` -ArgumentList @(${opts.args.map((a) => `'${esc(a)}'`).join(', ')})`
      : ''
  const launchLine = opts.isPackaged ? `Start-Process -FilePath '${esc(opts.exePath)}'${argLine}` : ''
  const ps = [
    `$targetPid = ${opts.pid}`,
    `Wait-Process -Id $targetPid -Timeout 15 -ErrorAction SilentlyContinue`,
    `Start-Sleep -Milliseconds 500`,
    `$oldDir = '${esc(opts.oldDir)}'`,
    `for ($i = 0; $i -lt 4; $i++) {`,
    `  if (-not (Test-Path -LiteralPath $oldDir)) { break }`,
    `  Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue`,
    `  Start-Sleep -Milliseconds 500`,
    `}`,
    launchLine,
    `Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue`
  ].join('\r\n')
  writeFileSync(scriptPath, ps, 'utf8')
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
    { detached: true, stdio: 'ignore', windowsHide: true }
  )
  child.unref()
}
