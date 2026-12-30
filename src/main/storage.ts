import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { basename, dirname, join, relative, resolve } from 'path'
import type { StorageMode } from '../shared/types'

export const STORAGE_POINTER_FILE = 'jarvis-storage.json'
export const STORAGE_REDIRECT_FILE = 'storage-redirect.json'
export const CONFIG_ITEMS = ['settings.json', 'memory.json', 'routines.json', 'threads.json', 'session.json', 'opencode'] as const
export const HEAVY_DATA_DIRS = ['models', 'clone'] as const
export const RECOMMENDED_FREE_BYTES = 9 * 1024 * 1024 * 1024
export const MIN_MIGRATION_MARGIN_BYTES = 200 * 1024 * 1024

export interface StorageConfig {
  mode: StorageMode
  dataDir?: string
}

export interface ResolvedStorage {
  dataDir: string
  mode: StorageMode
}

function normPath(p: string): string {
  const r = resolve(p)
  return r.length > 3 ? r.replace(/[\\/]+$/, '') : r
}

export function samePath(a: string, b: string): boolean {
  const na = normPath(a)
  const nb = normPath(b)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

export function isSubPath(parent: string, child: string): boolean {
  const np = normPath(parent)
  const nc = normPath(child)
  const p = process.platform === 'win32' ? np.toLowerCase() : np
  const c = process.platform === 'win32' ? nc.toLowerCase() : nc
  if (p === c) return false
  const sep = p.endsWith('\\') || p.endsWith('/') ? '' : process.platform === 'win32' ? '\\' : '/'
  return c.startsWith(p + sep)
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = filePath + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, filePath)
}

function isDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function resolveConfigDir(opts: {
  defaultAppData: string
  isPackaged: boolean
  envUserData?: string
}): string {
  if (!opts.isPackaged && opts.envUserData?.trim()) {
    return normPath(opts.envUserData.trim())
  }
  return normPath(opts.defaultAppData)
}

export function migratePortableConfigsToAppData(portableDataDir: string, targetConfigDir: string): string[] {
  if (samePath(portableDataDir, targetConfigDir) || !existsSync(portableDataDir)) return []
  mkdirSync(targetConfigDir, { recursive: true })
  const migrated: string[] = []
  for (const name of CONFIG_ITEMS) {
    const src = join(portableDataDir, name)
    const dst = join(targetConfigDir, name)
    if (!existsSync(src) || existsSync(dst)) continue
    try {
      cpSync(src, dst, { recursive: true })
      if (existsSync(dst)) {
        rmSync(src, { recursive: true, force: true })
        migrated.push(name)
      }
    } catch {}
  }
  return migrated
}

export function resolveStoragePath(opts: {
  exeDir: string
  defaultUserData: string
  isPackaged: boolean
  envUserData?: string
}): ResolvedStorage {
  if (!opts.isPackaged && opts.envUserData?.trim()) {
    return { dataDir: normPath(opts.envUserData.trim()), mode: 'custom' }
  }

  const pointerPath = join(opts.exeDir, STORAGE_POINTER_FILE)
  const redirectPath = join(opts.defaultUserData, STORAGE_REDIRECT_FILE)
  const cfg = readJsonSafe<StorageConfig>(pointerPath)

  if (cfg) {
    if (cfg.mode === 'portable') {
      return { dataDir: normPath(resolve(opts.exeDir, cfg.dataDir || 'data')), mode: 'portable' }
    }
    if (cfg.mode === 'custom' && cfg.dataDir?.trim()) {
      return { dataDir: normPath(cfg.dataDir.trim()), mode: 'custom' }
    }
    if (cfg.mode === 'appdata') {
      const red = readJsonSafe<{ dataDir?: string }>(redirectPath)
      if (red?.dataDir?.trim()) {
        return { dataDir: normPath(red.dataDir.trim()), mode: 'custom' }
      }
      return { dataDir: normPath(opts.defaultUserData), mode: 'appdata' }
    }
  }

  // Auto-detect portable layout when a `data` directory already sits next to Jarvis.exe
  const portableData = join(opts.exeDir, 'data')
  if (opts.isPackaged && isDir(portableData)) {
    return { dataDir: normPath(portableData), mode: 'portable' }
  }

  const red = readJsonSafe<{ dataDir?: string }>(redirectPath)
  if (red?.dataDir?.trim()) {
    return { dataDir: normPath(red.dataDir.trim()), mode: 'custom' }
  }

  return { dataDir: normPath(opts.defaultUserData), mode: 'appdata' }
}

export function normalizeTargetAppDir(pickedDir: string): string {
  const picked = normPath(pickedDir)
  if (basename(picked).toLowerCase() === 'jarvis') {
    return picked
  }
  return join(picked, 'Jarvis')
}

export function validateAppMoveTarget(
  currentAppDir: string,
  currentDataDir: string,
  targetAppDir: string,
  requiredBytes: number,
  freeBytes: number,
  configDir?: string
): { ok: true } | { ok: false; error: string } {
  if (!targetAppDir?.trim()) return { ok: false, error: 'TARGET_EMPTY' }
  if (samePath(currentAppDir, targetAppDir) || samePath(currentDataDir, targetAppDir)) {
    return { ok: false, error: 'TARGET_SAME' }
  }
  if (isSubPath(currentAppDir, targetAppDir) || isSubPath(currentDataDir, targetAppDir)) {
    return { ok: false, error: 'TARGET_INSIDE_CURRENT' }
  }
  if (isSubPath(targetAppDir, currentAppDir) || isSubPath(targetAppDir, currentDataDir)) {
    return { ok: false, error: 'CURRENT_INSIDE_TARGET' }
  }
  if (
    configDir &&
    (samePath(configDir, targetAppDir) || isSubPath(configDir, targetAppDir) || isSubPath(targetAppDir, configDir))
  ) {
    return { ok: false, error: samePath(configDir, targetAppDir) ? 'TARGET_SAME' : 'TARGET_INSIDE_CURRENT' }
  }
  const needed = Math.ceil(Math.max(0, requiredBytes) * 1.15) + MIN_MIGRATION_MARGIN_BYTES
  if (freeBytes >= 0 && freeBytes < needed) return { ok: false, error: 'INSUFFICIENT_SPACE' }
  return { ok: true }
}

export function normalizeTargetDataDir(pickedDir: string, exeDir: string): string {
  const picked = normPath(pickedDir)
  const exe = normPath(exeDir)
  if (samePath(picked, exe)) {
    return join(exe, 'data')
  }
  const leaf = basename(picked).toLowerCase()
  if (leaf === 'jarvis' || leaf === 'data') {
    return picked
  }
  return join(picked, 'Jarvis')
}

export function validateMigrationTarget(
  currentDir: string,
  targetDir: string,
  requiredBytes: number,
  freeBytes: number
): { ok: true } | { ok: false; error: string } {
  if (!targetDir?.trim()) return { ok: false, error: 'TARGET_EMPTY' }
  if (samePath(currentDir, targetDir)) return { ok: false, error: 'TARGET_SAME' }
  if (isSubPath(currentDir, targetDir)) return { ok: false, error: 'TARGET_INSIDE_CURRENT' }
  if (isSubPath(targetDir, currentDir)) return { ok: false, error: 'CURRENT_INSIDE_TARGET' }
  const needed = Math.ceil(Math.max(0, requiredBytes) * 1.15) + MIN_MIGRATION_MARGIN_BYTES
  if (freeBytes >= 0 && freeBytes < needed) return { ok: false, error: 'INSUFFICIENT_SPACE' }
  return { ok: true }
}

export function writeStoragePointer(
  exeDir: string,
  defaultUserData: string,
  targetDir: string
): { mode: StorageMode; via: 'exe' | 'redirect' } {
  const target = normPath(targetDir)
  const config: StorageConfig = samePath(target, defaultUserData)
    ? { mode: 'appdata' }
    : isSubPath(exeDir, target)
      ? { mode: 'portable', dataDir: relative(normPath(exeDir), target) || 'data' }
      : { mode: 'custom', dataDir: target }

  const pointerPath = join(exeDir, STORAGE_POINTER_FILE)
  const redirectPath = join(defaultUserData, STORAGE_REDIRECT_FILE)
  try {
    writeJsonAtomic(pointerPath, config)
    try {
      rmSync(redirectPath, { force: true })
    } catch {}
    return { mode: config.mode, via: 'exe' }
  } catch {
    if (config.mode === 'appdata') {
      try {
        rmSync(redirectPath, { force: true })
      } catch {}
    } else {
      writeJsonAtomic(redirectPath, { dataDir: target })
    }
    return { mode: config.mode, via: 'redirect' }
  }
}

export function rewriteVenvConfig(oldDataDir: string, newDataDir: string): boolean {
  const cfgPath = join(newDataDir, 'clone', 'venv', 'pyvenv.cfg')
  if (!existsSync(cfgPath)) return false
  try {
    const raw = readFileSync(cfgPath, 'utf8')
    const oldNorm = normPath(oldDataDir)
    const newNorm = normPath(newDataDir)
    const pairs: [string, string][] = [
      [oldNorm.replace(/\//g, '\\'), newNorm.replace(/\//g, '\\')],
      [oldNorm.replace(/\\/g, '/'), newNorm.replace(/\\/g, '/')]
    ]
    let updated = raw
    for (const [from, to] of pairs) {
      const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      updated = updated.replace(new RegExp(escaped, 'gi'), to)
    }
    if (updated === raw) return false
    writeFileSync(cfgPath, updated, 'utf8')
    return true
  } catch {
    return false
  }
}
