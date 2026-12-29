import { execFile, spawnSync } from 'child_process'
import { existsSync, readdirSync, statSync } from 'fs'
import { readdir, stat } from 'fs/promises'
import { join } from 'path'
import { promisify } from 'util'
import type { PythonCandidate, PythonStatus } from '../shared/types'

const execFileAsync = promisify(execFile)

export const PYTHON_MIN_MINOR = 10
export const PYTHON_MAX_MINOR = 12
export const PYTHON_RECOMMENDED = '3.11'

const SOURCE_RANK: Record<PythonCandidate['source'], number> = {
  'jarvis-venv': 0,
  'jarvis-portable': 1,
  'system-py': 2,
  'system-path': 3
}

const MINOR_RANK: Record<number, number> = {
  11: 0,
  12: 1,
  10: 2
}

const WINDOWS_APPS_RE = /[\\/]microsoft[\\/]windowsapps[\\/]/i

export function parsePythonVersion(raw: string): { version: string; major: number; minor: number; patch: number } | null {
  const m = /(?:Python\s+)?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(raw.trim())
  if (!m) return null
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = m[3] ? Number(m[3]) : 0
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null
  return { version: `${major}.${minor}.${patch}`, major, minor, patch }
}

export function isCompatiblePython(v: { major: number; minor: number; arch?: string }): boolean {
  return (
    v.major === 3 &&
    v.minor >= PYTHON_MIN_MINOR &&
    v.minor <= PYTHON_MAX_MINOR &&
    (v.arch === undefined || v.arch === 'x64')
  )
}

export function parsePyLauncherOutput(output: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const m = /([A-Za-z]:\\.*?python\.exe)\s*$/i.exec(line)
    if (!m) continue
    const p = m[1].trim()
    if (WINDOWS_APPS_RE.test(p)) continue
    const key = p.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  return out
}

export function evaluatePythonCandidates(candidates: PythonCandidate[]): PythonStatus {
  const dedup = new Map<string, PythonCandidate>()
  for (const c of candidates) {
    if (!c.path || WINDOWS_APPS_RE.test(c.path)) continue
    const key = c.path.toLowerCase()
    const prev = dedup.get(key)
    if (!prev || SOURCE_RANK[c.source] < SOURCE_RANK[prev.source]) {
      dedup.set(key, c)
    }
  }
  const found = [...dedup.values()]
  const compatible = found.filter((c) => isCompatiblePython(c))
  if (compatible.length > 0) {
    compatible.sort((a, b) => {
      const s = SOURCE_RANK[a.source] - SOURCE_RANK[b.source]
      if (s !== 0) return s
      const m = (MINOR_RANK[a.minor] ?? 9) - (MINOR_RANK[b.minor] ?? 9)
      if (m !== 0) return m
      return b.patch - a.patch
    })
    return {
      status: 'ok',
      recommended: PYTHON_RECOMMENDED,
      minVersion: `3.${PYTHON_MIN_MINOR}`,
      maxVersion: `3.${PYTHON_MAX_MINOR}`,
      compatible: compatible[0],
      found
    }
  }
  if (found.length > 0) {
    const versions = [...new Set(found.map((c) => `${c.version}${c.arch !== 'x64' ? ` (${c.arch})` : ''}`))].join(', ')
    return {
      status: 'incompatible',
      recommended: PYTHON_RECOMMENDED,
      minVersion: `3.${PYTHON_MIN_MINOR}`,
      maxVersion: `3.${PYTHON_MAX_MINOR}`,
      found,
      reason: `Found Python ${versions}; requires 3.${PYTHON_MIN_MINOR}–3.${PYTHON_MAX_MINOR} (x64)`
    }
  }
  return {
    status: 'missing',
    recommended: PYTHON_RECOMMENDED,
    minVersion: `3.${PYTHON_MIN_MINOR}`,
    maxVersion: `3.${PYTHON_MAX_MINOR}`,
    found: [],
    reason: `Python 3.${PYTHON_MIN_MINOR}–3.${PYTHON_MAX_MINOR} (x64) not found`
  }
}

function scanPortablePython(root: string, maxDepth = 2): string[] {
  const out: string[] = []
  if (!existsSync(root)) return out
  const walk = (dir: string, depth: number) => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      try {
        const st = statSync(full)
        if (st.isFile() && name.toLowerCase() === 'python.exe') {
          out.push(full)
        } else if (st.isDirectory() && depth < maxDepth) {
          walk(full, depth + 1)
        }
      } catch {}
    }
  }
  walk(root, 0)
  return out
}

function probeExecutable(exe: string, source: PythonCandidate['source']): PythonCandidate | null {
  if (!exe || WINDOWS_APPS_RE.test(exe) || !existsSync(exe)) return null
  try {
    const res = spawnSync(
      exe,
      ['-c', 'import sys, platform; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}|{platform.architecture()[0]}|{platform.machine()}")'],
      { timeout: 3000, windowsHide: true, encoding: 'utf8' }
    )
    if (res.status !== 0 || !res.stdout) return null
    const line = res.stdout.trim().split(/\r?\n/).pop() || ''
    const [verRaw = '', bitsRaw = '', machRaw = ''] = line.split('|')
    const parsed = parsePythonVersion(verRaw)
    if (!parsed) return null
    let arch: PythonCandidate['arch'] = 'unknown'
    if (bitsRaw === '64bit' && /amd64|x86_64|x64/i.test(machRaw)) arch = 'x64'
    else if (/arm64|aarch64/i.test(machRaw)) arch = 'arm64'
    else if (bitsRaw === '32bit') arch = 'x86'
    return { path: exe, ...parsed, arch, source }
  } catch {
    return null
  }
}

export function detectPython(base: string, opts?: { includeDev?: boolean; devVoiceDir?: string }): PythonStatus {
  const targets: { path: string; source: PythonCandidate['source'] }[] = []
  const seen = new Set<string>()
  const add = (p: string, source: PythonCandidate['source']) => {
    const trimmed = p.trim()
    if (!trimmed || WINDOWS_APPS_RE.test(trimmed)) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    targets.push({ path: trimmed, source })
  }

  // 1. Jarvis AppData venv & portable Python
  add(join(base, 'clone', 'venv', 'Scripts', 'python.exe'), 'jarvis-venv')
  for (const p of scanPortablePython(join(base, 'clone', '.python'))) add(p, 'jarvis-portable')

  // 2. Development checkout (never checked in packaged builds)
  if (opts?.includeDev && opts?.devVoiceDir) {
    add(join(opts.devVoiceDir, '.venv', 'Scripts', 'python.exe'), 'jarvis-venv')
    for (const p of scanPortablePython(join(opts.devVoiceDir, '.python'))) add(p, 'jarvis-portable')
  }

  // 3. Windows Python launcher (py -0p)
  try {
    const pyRes = spawnSync('py', ['-0p'], { timeout: 3000, windowsHide: true, encoding: 'utf8' })
    if (pyRes.status === 0 && pyRes.stdout) {
      for (const p of parsePyLauncherOutput(pyRes.stdout)) add(p, 'system-py')
    }
  } catch {}

  // 4. python / python3 on PATH
  for (const cmd of ['python', 'python3']) {
    try {
      const wRes = spawnSync('where.exe', [cmd], { timeout: 3000, windowsHide: true, encoding: 'utf8' })
      if (wRes.status === 0 && wRes.stdout) {
        for (const line of wRes.stdout.split(/\r?\n/)) {
          const p = line.trim()
          if (p.toLowerCase().endsWith('.exe')) add(p, 'system-path')
        }
      }
    } catch {}
  }

  const candidates: PythonCandidate[] = []
  for (const t of targets) {
    const c = probeExecutable(t.path, t.source)
    if (c) candidates.push(c)
  }
  return evaluatePythonCandidates(candidates)
}

async function scanPortablePythonAsync(root: string, maxDepth = 2): Promise<string[]> {
  const out: string[] = []
  if (!existsSync(root)) return out
  const walk = async (dir: string, depth: number) => {
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      try {
        const st = await stat(full)
        if (st.isFile() && name.toLowerCase() === 'python.exe') {
          out.push(full)
        } else if (st.isDirectory() && depth < maxDepth) {
          await walk(full, depth + 1)
        }
      } catch {}
    }
  }
  await walk(root, 0)
  return out
}

async function probeExecutableAsync(exe: string, source: PythonCandidate['source']): Promise<PythonCandidate | null> {
  if (!exe || WINDOWS_APPS_RE.test(exe) || !existsSync(exe)) return null
  try {
    const { stdout } = await execFileAsync(
      exe,
      ['-c', 'import sys, platform; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}|{platform.architecture()[0]}|{platform.machine()}")'],
      { timeout: 3000, windowsHide: true, encoding: 'utf8' }
    )
    if (!stdout) return null
    const line = stdout.trim().split(/\r?\n/).pop() || ''
    const [verRaw = '', bitsRaw = '', machRaw = ''] = line.split('|')
    const parsed = parsePythonVersion(verRaw)
    if (!parsed) return null
    let arch: PythonCandidate['arch'] = 'unknown'
    if (bitsRaw === '64bit' && /amd64|x86_64|x64/i.test(machRaw)) arch = 'x64'
    else if (/arm64|aarch64/i.test(machRaw)) arch = 'arm64'
    else if (bitsRaw === '32bit') arch = 'x86'
    return { path: exe, ...parsed, arch, source }
  } catch {
    return null
  }
}

/** Non-blocking variant of detectPython so startup and settings checks never stall the main process. */
export async function detectPythonAsync(base: string, opts?: { includeDev?: boolean; devVoiceDir?: string }): Promise<PythonStatus> {
  const targets: { path: string; source: PythonCandidate['source'] }[] = []
  const seen = new Set<string>()
  const add = (p: string, source: PythonCandidate['source']) => {
    const trimmed = p.trim()
    if (!trimmed || WINDOWS_APPS_RE.test(trimmed)) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    targets.push({ path: trimmed, source })
  }

  add(join(base, 'clone', 'venv', 'Scripts', 'python.exe'), 'jarvis-venv')
  for (const p of await scanPortablePythonAsync(join(base, 'clone', '.python'))) add(p, 'jarvis-portable')

  if (opts?.includeDev && opts?.devVoiceDir) {
    add(join(opts.devVoiceDir, '.venv', 'Scripts', 'python.exe'), 'jarvis-venv')
    for (const p of await scanPortablePythonAsync(join(opts.devVoiceDir, '.python'))) add(p, 'jarvis-portable')
  }

  const [pyOut, wherePy, wherePy3] = await Promise.all([
    execFileAsync('py', ['-0p'], { timeout: 3000, windowsHide: true, encoding: 'utf8' }).then((r) => r.stdout || '', () => ''),
    execFileAsync('where.exe', ['python'], { timeout: 3000, windowsHide: true, encoding: 'utf8' }).then((r) => r.stdout || '', () => ''),
    execFileAsync('where.exe', ['python3'], { timeout: 3000, windowsHide: true, encoding: 'utf8' }).then((r) => r.stdout || '', () => '')
  ])
  for (const p of parsePyLauncherOutput(pyOut)) add(p, 'system-py')
  for (const out of [wherePy, wherePy3]) {
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim()
      if (p.toLowerCase().endsWith('.exe')) add(p, 'system-path')
    }
  }

  const results = await Promise.all(targets.map((t) => probeExecutableAsync(t.path, t.source)))
  const candidates = results.filter((c): c is PythonCandidate => c !== null)
  return evaluatePythonCandidates(candidates)
}
