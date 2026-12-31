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
import { lstat, readdir } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { pipeline } from 'stream/promises'
import type { StorageMoveProgress } from '../shared/types'
import {
  CONFIG_ITEMS,
  HEAVY_DATA_DIRS,
  STORAGE_POINTER_FILE,
  STORAGE_REDIRECT_FILE,
  isSubPath,
  rewriteVenvConfig,
  samePath,
  validateAppMoveTarget
} from './storage'

const CONFIG_ITEMS_LOWER = new Set<string>(CONFIG_ITEMS.map((n) => n.toLowerCase()))
const HEAVY_DATA_LOWER = new Set<string>(HEAVY_DATA_DIRS.map((n) => n.toLowerCase()))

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

function sumDirExcluding(dir: string, skipAbs?: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  const skipNorm = skipAbs?.toLowerCase().replace(/[\\/]+$/, '')
  for (const name of entries) {
    const full = join(dir, name)
    if (skipNorm && full.toLowerCase().replace(/[\\/]+$/, '') === skipNorm) continue
    try {
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      if (st.isFile()) total += st.size
      else if (st.isDirectory()) total += sumDirExcluding(full, skipAbs)
    } catch {}
  }
  return total
}

export function measureAppFolderBytes(appDir: string, dataDir: string, configDir?: string): number {
  const skipData = isSubPath(appDir, dataDir) ? dataDir : undefined
  const appBytes = sumDirExcluding(appDir, skipData)
  if (configDir && samePath(dataDir, configDir)) {
    return appBytes + sumDirBytes(join(dataDir, 'models'), false) + sumDirBytes(join(dataDir, 'clone'), false)
  }
  let dataBytes = 0
  if (existsSync(dataDir)) {
    let entries: string[] = []
    try {
      entries = readdirSync(dataDir)
    } catch {}
    for (const name of entries) {
      const lower = name.toLowerCase()
      if (TRANSIENT_TOP_LEVEL.has(lower) || CONFIG_ITEMS_LOWER.has(lower)) continue
      const full = join(dataDir, name)
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        if (st.isFile()) dataBytes += st.size
        else if (st.isDirectory()) dataBytes += sumDirBytes(full, false)
      } catch {}
    }
  }
  return appBytes + dataBytes
}

const ASYNC_STAT_BATCH = 64

async function sumDirBytesAsync(dir: string, skipTopLevel: boolean): Promise<number> {
  let total = 0
  const stack: { dir: string; top: boolean }[] = [{ dir, top: skipTopLevel }]
  let ops = 0
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries
    try {
      entries = await readdir(cur.dir, { withFileTypes: true })
    } catch {
      continue
    }
    const files: string[] = []
    for (const ent of entries) {
      if (cur.top && TRANSIENT_TOP_LEVEL.has(ent.name.toLowerCase())) continue
      if (ent.isSymbolicLink()) continue
      const full = join(cur.dir, ent.name)
      if (ent.isDirectory()) stack.push({ dir: full, top: false })
      else if (ent.isFile()) files.push(full)
    }
    for (let i = 0; i < files.length; i += ASYNC_STAT_BATCH) {
      const batch = files.slice(i, i + ASYNC_STAT_BATCH)
      const sizes = await Promise.all(
        batch.map(async (f) => {
          try {
            const st = await lstat(f)
            return st.isSymbolicLink() || !st.isFile() ? 0 : st.size
          } catch {
            return 0
          }
        })
      )
      for (const sz of sizes) total += sz
      ops++
      if (ops % 4 === 0) await new Promise<void>((r) => setImmediate(r))
    }
  }
  return total
}

async function sumDirExcludingAsync(dir: string, skipAbs?: string): Promise<number> {
  let total = 0
  const skipNorm = skipAbs?.toLowerCase().replace(/[\\/]+$/, '')
  const stack: string[] = [dir]
  let ops = 0
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries
    try {
      entries = await readdir(cur, { withFileTypes: true })
    } catch {
      continue
    }
    const files: string[] = []
    for (const ent of entries) {
      const full = join(cur, ent.name)
      if (skipNorm && full.toLowerCase().replace(/[\\/]+$/, '') === skipNorm) continue
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) stack.push(full)
      else if (ent.isFile()) files.push(full)
    }
    for (let i = 0; i < files.length; i += ASYNC_STAT_BATCH) {
      const batch = files.slice(i, i + ASYNC_STAT_BATCH)
      const sizes = await Promise.all(
        batch.map(async (f) => {
          try {
            const st = await lstat(f)
            return st.isSymbolicLink() || !st.isFile() ? 0 : st.size
          } catch {
            return 0
          }
        })
      )
      for (const sz of sizes) total += sz
      ops++
      if (ops % 4 === 0) await new Promise<void>((r) => setImmediate(r))
    }
  }
  return total
}

/** Non-blocking variant of measureAppFolderBytes so large portable/venv folders never freeze the Electron main loop. */
export async function measureAppFolderBytesAsync(appDir: string, dataDir: string, configDir?: string): Promise<number> {
  const skipData = appDir && isSubPath(appDir, dataDir) ? dataDir : undefined
  const appBytes = appDir ? await sumDirExcludingAsync(appDir, skipData) : 0
  if (configDir && samePath(dataDir, configDir)) {
    const [modelsBytes, cloneBytes] = await Promise.all([
      sumDirBytesAsync(join(dataDir, 'models'), false),
      sumDirBytesAsync(join(dataDir, 'clone'), false)
    ])
    return appBytes + modelsBytes + cloneBytes
  }
  let dataBytes = 0
  let entries
  try {
    entries = await readdir(dataDir, { withFileTypes: true })
  } catch {
    return appBytes
  }
  for (const ent of entries) {
    const lower = ent.name.toLowerCase()
    if (TRANSIENT_TOP_LEVEL.has(lower) || CONFIG_ITEMS_LOWER.has(lower)) continue
    if (ent.isSymbolicLink()) continue
    const full = join(dataDir, ent.name)
    if (ent.isFile()) {
      try {
        const st = await lstat(full)
        if (!st.isSymbolicLink() && st.isFile()) dataBytes += st.size
      } catch {}
    } else if (ent.isDirectory()) {
      dataBytes += await sumDirBytesAsync(full, false)
    }
  }
  return appBytes + dataBytes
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

function relinkMovedUvVenv(newDataDir: string): void {
  const uvExe = join(newDataDir, 'clone', '.tools', 'uv.exe')
  const venvDir = join(newDataDir, 'clone', 'venv')
  const pyRoot = join(newDataDir, 'clone', '.python')
  if (!existsSync(uvExe) || !existsSync(venvDir) || !existsSync(pyRoot)) return
  try {
    const entries = readdirSync(pyRoot)
    const pyDir = entries.find((n) => n.startsWith('cpython-3.11') && existsSync(join(pyRoot, n, 'python.exe')))
    if (!pyDir) return
    const basePy = join(pyRoot, pyDir, 'python.exe')
    const help = spawnSync(uvExe, ['--help'], { timeout: 3000, windowsHide: true, encoding: 'utf8' })
    const tlsArgs = (help.stdout || '').includes('--system-certs')
      ? ['--system-certs']
      : (help.stdout || '').includes('--native-tls')
        ? ['--native-tls']
        : []
    spawnSync(uvExe, [...tlsArgs, 'venv', '--no-python-downloads', '--python', basePy, '--allow-existing', venvDir], {
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, UV_PYTHON_INSTALL_DIR: pyRoot }
    })
  } catch {}
}

function copyTreeWithRobocopy(src: string, dst: string): Promise<void> {
  mkdirSync(dst, { recursive: true })
  return new Promise((resolve, reject) => {
    const child = spawn(
      'robocopy.exe',
      [src, dst, '/E', '/COPY:DAT', '/SL', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'],
      { windowsHide: true, stdio: 'ignore' }
    )
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      reject(new Error(`robocopy timed out for ${src}`))
    }, 10 * 60_000)
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(new Error(`robocopy spawn failed for ${src}: ${err.message}`))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      // robocopy exit codes 0-7 indicate success; >= 8 or null indicates failure
      if (code === null || code >= 8) reject(new Error(`robocopy failed (exit ${code}) for ${src}`))
      else resolve()
    })
  })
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
      const approx = await sumDirBytesAsync(src, false)
      await copyTreeWithRobocopy(src, dst)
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

export async function migrateAppFolder(opts: {
  appDir: string
  oldDataDir: string
  newAppDir: string
  configDir?: string
  onProgress?: (p: StorageMoveProgress) => void
}): Promise<{ newAppDir: string; newDataDir: string }> {
  const emit = (p: StorageMoveProgress) => opts.onProgress?.(p)
  emit({ phase: 'preparing', copiedBytes: 0, totalBytes: 0, detail: 'Проверка места и прав…' })

  const totalBytes = await measureAppFolderBytesAsync(opts.appDir, opts.oldDataDir, opts.configDir)
  const freeBytes = getDriveFreeBytes(opts.newAppDir)
  const check = validateAppMoveTarget(opts.appDir, opts.oldDataDir, opts.newAppDir, totalBytes, freeBytes, opts.configDir)
  if (!check.ok) throw new Error(check.error)
  if (!testDirWritable(opts.newAppDir)) throw new Error('TARGET_NOT_WRITABLE')

  const createdNewApp = !existsSync(opts.newAppDir)
  const newDataDir = join(opts.newAppDir, 'data')
  mkdirSync(opts.newAppDir, { recursive: true })
  mkdirSync(newDataDir, { recursive: true })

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
    // 1. Copy application binaries & resources (excluding the active data dir and jarvis-storage.json)
    const appEntries = readdirSync(opts.appDir)
    for (const name of appEntries) {
      const lower = name.toLowerCase()
      const src = join(opts.appDir, name)
      if (lower === 'data' || lower === STORAGE_POINTER_FILE.toLowerCase() || samePath(src, opts.oldDataDir)) continue
      const dst = join(opts.newAppDir, name)
      const st = lstatSync(src)
      if (st.isSymbolicLink()) continue
      const label = `Копирование программы: ${name}…`
      emit({ phase: 'copying', copiedBytes, totalBytes, detail: label })
      if (st.isDirectory()) {
        await copyDirRecursive(src, dst, (d) => addBytes(d, label), { allowOptionalSkip: false, isCloneDir: false })
      } else if (st.isFile()) {
        await copyFileStream(src, dst, (d) => addBytes(d, label))
      }
    }

    // 2. Copy persistent heavy data folder (models, voices, clone venv/.python); configs stay in AppData
    if (existsSync(opts.oldDataDir)) {
      const oldIsConfig = Boolean(opts.configDir && samePath(opts.oldDataDir, opts.configDir))
      const dataEntries = readdirSync(opts.oldDataDir)
      for (const name of dataEntries) {
        const lower = name.toLowerCase()
        if (oldIsConfig) {
          if (!HEAVY_DATA_LOWER.has(lower)) continue
        } else if (TRANSIENT_TOP_LEVEL.has(lower) || CONFIG_ITEMS_LOWER.has(lower)) {
          continue
        }
        const src = join(opts.oldDataDir, name)
        const dst = join(newDataDir, name)
        const st = lstatSync(src)
        if (st.isSymbolicLink()) continue
        const isOptional = OPTIONAL_TOP_LEVEL.has(lower)
        const label = `Копирование данных: ${name}…`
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

    emit({ phase: 'verifying', copiedBytes: totalBytes, totalBytes, detail: 'Проверка перенесённой программы…' })
    writeFileSync(join(opts.newAppDir, STORAGE_POINTER_FILE), JSON.stringify({ mode: 'portable', dataDir: 'data' }, null, 2), 'utf8')
    rewriteVenvConfig(opts.oldDataDir, newDataDir)
    relinkMovedUvVenv(newDataDir)

    if (existsSync(join(opts.appDir, 'Jarvis.exe')) && !existsSync(join(opts.newAppDir, 'Jarvis.exe'))) {
      throw new Error('VERIFY_MISSING_EXE')
    }
    if (existsSync(join(opts.oldDataDir, 'models')) && !existsSync(join(newDataDir, 'models'))) {
      throw new Error('VERIFY_MISSING_MODELS')
    }
    const newPy = join(newDataDir, 'clone', 'venv', 'Scripts', 'python.exe')
    if (existsSync(newPy)) {
      const pyCheck = spawnSync(newPy, ['-c', 'import sys; print(sys.version)'], {
        timeout: 5000,
        windowsHide: true,
        encoding: 'utf8'
      })
      if (pyCheck.status !== 0) throw new Error('VERIFY_PYTHON_FAILED')
    }

    emit({ phase: 'restarting', copiedBytes: totalBytes, totalBytes, detail: 'Перезапуск Jarvis…' })
    return { newAppDir: opts.newAppDir, newDataDir }
  } catch (e: any) {
    if (createdNewApp) {
      try {
        rmSync(opts.newAppDir, { recursive: true, force: true })
      } catch {}
    }
    emit({ phase: 'error', copiedBytes: 0, totalBytes, error: String(e?.message || e) })
    throw e
  }
}

export function buildPostQuitAppMoveScript(opts: {
  pid: number
  dataInsideOldApp: boolean
  oldDataIsAppData: boolean
}): string {
  const removeOldDataLine = opts.dataInsideOldApp
    ? ''
    : opts.oldDataIsAppData
      ? `  foreach ($sub in @('models', 'clone', 'tmp')) { Remove-DirRobust (Join-Path $oldData $sub) }`
      : `  Remove-DirRobust $oldData`
  const doneCheck = opts.dataInsideOldApp
    ? `  if (-not (Test-Path -LiteralPath $oldApp)) { break }`
    : opts.oldDataIsAppData
      ? `  if (-not (Test-Path -LiteralPath $oldApp) -and -not (Test-Path -LiteralPath (Join-Path $oldData 'models')) -and -not (Test-Path -LiteralPath (Join-Path $oldData 'clone'))) { break }`
      : `  if (-not (Test-Path -LiteralPath $oldApp) -and -not (Test-Path -LiteralPath $oldData)) { break }`

  // Pass all paths via environment variables (no single-quote interpolation / Unicode quote injection)
  // and save with UTF-8 BOM so Windows PowerShell 5.1 reads non-ASCII characters accurately.
  return [
    `$logFile = Join-Path $env:TEMP 'jarvis-app-move.log'`,
    `function Write-MoveLog([string]$msg) { try { Add-Content -LiteralPath $logFile -Value ("$(Get-Date -Format o) " + $msg) -Encoding utf8 } catch {} }`,
    `Set-Location -LiteralPath $env:TEMP`,
    `$targetPid = ${opts.pid}`,
    `Wait-Process -Id $targetPid -Timeout 20 -ErrorAction SilentlyContinue`,
    `Start-Sleep -Milliseconds 800`,
    `$oldApp = $env:J_OLD_APP`,
    `$newApp = $env:J_NEW_APP`,
    `$oldData = $env:J_OLD_DATA`,
    `$oldPrefix = $oldApp + '\\'`,
    `$oldDataPrefix = $oldData + '\\'`,
    `$newPrefix = $newApp + '\\'`,
    `$newExe = Join-Path $newApp $env:J_EXE_NAME`,
    `Write-MoveLog "Start move finish: oldApp=$oldApp newApp=$newApp oldData=$oldData"`,
    `function Replace-Prefix([string]$val) {`,
    `  if (-not $val) { return $null }`,
    `  if ($val.Equals($oldApp, [StringComparison]::OrdinalIgnoreCase)) { return $newApp }`,
    `  if ($val.StartsWith($oldPrefix, [StringComparison]::OrdinalIgnoreCase)) { return $newApp + $val.Substring($oldApp.Length) }`,
    `  return $null`,
    `}`,
    `function Is-UnderOld([string]$val) {`,
    `  if (-not $val) { return $false }`,
    `  if ($val.StartsWith($newPrefix, [StringComparison]::OrdinalIgnoreCase) -or $val.Equals($newApp, [StringComparison]::OrdinalIgnoreCase)) { return $false }`,
    `  if ($val.IndexOf($oldPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $val.Equals($oldApp, [StringComparison]::OrdinalIgnoreCase)) { return $true }`,
    opts.dataInsideOldApp || opts.oldDataIsAppData
      ? `  return $false`
      : `  return ($val.IndexOf($oldDataPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $val.Equals($oldData, [StringComparison]::OrdinalIgnoreCase))`,
    `}`,
    `function Stop-OldHandles {`,
    `  try {`,
    `    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {`,
    `      if ($_.ProcessId -eq $PID) { return }`,
    `      $exe = [string]$_.ExecutablePath`,
    `      $cmd = [string]$_.CommandLine`,
    `      if ((Is-UnderOld $exe) -or (Is-UnderOld $cmd)) {`,
    `        Write-MoveLog "Stopping stale process $($_.ProcessId): $($_.Name)"`,
    `        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue`,
    `      }`,
    `    }`,
    `  } catch {}`,
    `}`,
    `function Remove-DirRobust([string]$dir) {`,
    `  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { return }`,
    `  try { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue } catch {}`,
    `  if (Test-Path -LiteralPath $dir) {`,
    `    $ext = if ($dir.StartsWith('\\\\?\\')) { $dir } else { '\\\\?\\' + $dir }`,
    `    try { & cmd.exe /d /c "rmdir /s /q ""$ext""" | Out-Null } catch {}`,
    `  }`,
    `}`,
    // Update Desktop & Start Menu shortcuts pointing at the old folder
    `try {`,
    `  $ws = New-Object -ComObject WScript.Shell`,
    `  $roots = @([Environment]::GetFolderPath('Desktop'), (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'))`,
    `  foreach ($root in $roots) {`,
    `    if (-not (Test-Path -LiteralPath $root)) { continue }`,
    `    Get-ChildItem -LiteralPath $root -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {`,
    `      try {`,
    `        $sc = $ws.CreateShortcut($_.FullName)`,
    `        $nt = Replace-Prefix $sc.TargetPath`,
    `        if ($nt) {`,
    `          $sc.TargetPath = $nt`,
    `          $nw = Replace-Prefix $sc.WorkingDirectory`,
    `          if ($nw) { $sc.WorkingDirectory = $nw }`,
    `          $ni = Replace-Prefix $sc.IconLocation`,
    `          if ($ni) { $sc.IconLocation = $ni }`,
    `          $sc.Save()`,
    `        }`,
    `      } catch {}`,
    `    }`,
    `  }`,
    `} catch {}`,
    // Update HKCU Uninstall registry entries only (never touch unrelated HKCU\Software keys)
    `try {`,
    `  $hive = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'`,
    `  if (Test-Path -LiteralPath $hive) {`,
    `    Get-ChildItem -LiteralPath $hive -ErrorAction SilentlyContinue | ForEach-Object {`,
    `      $kp = $_.PSPath`,
    `      $props = Get-ItemProperty -LiteralPath $kp -ErrorAction SilentlyContinue`,
    `      if (-not $props) { return }`,
    `      foreach ($valName in @('InstallLocation', 'DisplayIcon', 'UninstallString', 'QuietUninstallString')) {`,
    `        $v = $props.$valName`,
    `        if ($v -is [string]) {`,
    `          $idx = $v.IndexOf($oldApp, [StringComparison]::OrdinalIgnoreCase)`,
    `          if ($idx -ge 0) {`,
    `            $endIdx = $idx + $oldApp.Length`,
    `            $boundaryOk = ($endIdx -eq $v.Length) -or (@('\\', '/', '"', ',', ' ') -contains $v[$endIdx])`,
    `            if ($boundaryOk) {`,
    `              $nv = $v.Substring(0, $idx) + $newApp + $v.Substring($endIdx)`,
    `              Set-ItemProperty -LiteralPath $kp -Name $valName -Value $nv -ErrorAction SilentlyContinue`,
    `            }`,
    `          }`,
    `        }`,
    `      }`,
    `    }`,
    `  }`,
    `} catch {}`,
    // Release any lingering child handles and remove old folders cleanly (never wipe AppData configs/memory!)
    `for ($i = 0; $i -lt 20; $i++) {`,
    `  if ($i -eq 0 -or $i -eq 3 -or $i -eq 8) { Stop-OldHandles }`,
    `  Remove-DirRobust $oldApp`,
    removeOldDataLine,
    doneCheck,
    `  Start-Sleep -Milliseconds 750`,
    `}`,
    `if (Test-Path -LiteralPath $oldApp) { Write-MoveLog "WARN: oldApp still exists after retries: $oldApp" } else { Write-MoveLog "Removed oldApp cleanly" }`,
    `if ($env:J_REDIRECT) { Remove-Item -LiteralPath $env:J_REDIRECT -Force -ErrorAction SilentlyContinue }`,
    `if (Test-Path -LiteralPath $newExe) { Start-Process -FilePath $newExe -WorkingDirectory $newApp }`,
    `Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue`
  ].filter(Boolean).join('\r\n')
}

export function spawnPostQuitAppMoveFinish(opts: {
  pid: number
  oldAppDir: string
  oldDataDir: string
  newAppDir: string
  defaultAppData: string
  exeName?: string
}): void {
  const exeName = opts.exeName || 'Jarvis.exe'
  const oldApp = opts.oldAppDir.replace(/[\\/]+$/, '')
  const newApp = opts.newAppDir.replace(/[\\/]+$/, '')
  const oldData = opts.oldDataDir.replace(/[\\/]+$/, '')
  const dataInsideOldApp = isSubPath(oldApp, oldData) || oldApp.toLowerCase() === oldData.toLowerCase()
  const oldDataIsAppData = samePath(oldData, opts.defaultAppData)
  const redirectPath = join(opts.defaultAppData, STORAGE_REDIRECT_FILE)
  const scriptPath = join(tmpdir(), `jarvis-app-move-${process.pid}-${Date.now()}.ps1`)

  const ps = buildPostQuitAppMoveScript({ pid: opts.pid, dataInsideOldApp, oldDataIsAppData })
  writeFileSync(scriptPath, '\uFEFF' + ps, 'utf8')
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
    {
      cwd: tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        J_OLD_APP: oldApp,
        J_NEW_APP: newApp,
        J_OLD_DATA: oldData,
        J_EXE_NAME: exeName,
        J_REDIRECT: redirectPath
      }
    }
  )
  child.unref()
}
