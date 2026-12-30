import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DEFAULT_SETTINGS, type PythonCandidate } from '../src/shared/types.ts'
import {
  detectPythonAsync,
  evaluatePythonCandidates,
  isCompatiblePython,
  parsePyLauncherOutput,
  parsePythonVersion
} from '../src/main/python-check.ts'
import {
  CATALOG,
  F5_MODEL_BYTES,
  isAssetInstalled,
  isF5Installed,
  isFileValid
} from '../src/main/assets-check.ts'

test('default voices use Russian Jarvis Piper and English Jarvis High', () => {
  assert.equal(DEFAULT_SETTINGS.voiceRu, 'ru_RU-jarvis-medium')
  assert.equal(DEFAULT_SETTINGS.voiceEn, 'jarvis-high')
})

test('catalog restores jarvis-high and excludes removed legacy voices', () => {
  const ids = new Set(CATALOG.map((d) => d.id))
  assert.ok(ids.has('piper-runtime'))
  assert.ok(ids.has('ru_RU-jarvis-medium'))
  assert.ok(ids.has('jarvis-high'))
  assert.ok(ids.has('f5-jarvis-voice'))
  for (const legacy of ['jarvis-medium', 'ru_RU-denis-medium', 'ru_RU-dmitri-medium', 'ru_RU-ruslan-medium', 'ru_RU-irina-medium']) {
    assert.equal(ids.has(legacy), false, `legacy voice ${legacy} must stay removed`)
  }
  const jh = CATALOG.find((d) => d.id === 'jarvis-high')!
  assert.equal(jh.required, true)
  assert.equal(jh.files?.length, 2)
})

test('python-check parses versions and py launcher output cleanly', () => {
  assert.deepEqual(parsePythonVersion('3.11.18'), { version: '3.11.18', major: 3, minor: 11, patch: 18 })
  assert.deepEqual(parsePythonVersion('Python 3.12'), { version: '3.12.0', major: 3, minor: 12, patch: 0 })
  assert.equal(parsePythonVersion('not-a-version'), null)

  assert.equal(isCompatiblePython({ major: 3, minor: 10, arch: 'x64' }), true)
  assert.equal(isCompatiblePython({ major: 3, minor: 11, arch: 'x64' }), true)
  assert.equal(isCompatiblePython({ major: 3, minor: 12, arch: 'x64' }), true)
  assert.equal(isCompatiblePython({ major: 3, minor: 9, arch: 'x64' }), false)
  assert.equal(isCompatiblePython({ major: 3, minor: 13, arch: 'x64' }), false)
  assert.equal(isCompatiblePython({ major: 3, minor: 14, arch: 'x64' }), false)
  assert.equal(isCompatiblePython({ major: 3, minor: 11, arch: 'x86' }), false)

  const pyOut = [
    ' -V:3.14 *        C:\\Python314\\python.exe',
    ' -V:Astral/CPython3.11.18 C:\\Users\\Test\\AppData\\Roaming\\Jarvis\\clone\\.python\\cpython-3.11.18\\python.exe',
    ' -V:3.11          C:\\Users\\Test\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe'
  ].join('\r\n')
  const paths = parsePyLauncherOutput(pyOut)
  assert.equal(paths.length, 2)
  assert.ok(paths.every((p) => !/WindowsApps/i.test(p)))
})

test('evaluatePythonCandidates handles ok, incompatible, missing, and priority', () => {
  assert.equal(evaluatePythonCandidates([]).status, 'missing')

  const only314: PythonCandidate = {
    path: 'C:\\Python314\\python.exe',
    version: '3.14.2',
    major: 3,
    minor: 14,
    patch: 2,
    arch: 'x64',
    source: 'system-py'
  }
  const inc = evaluatePythonCandidates([only314])
  assert.equal(inc.status, 'incompatible')
  assert.match(inc.reason || '', /3\.14\.2/)

  const only32bit: PythonCandidate = {
    path: 'C:\\Python311-32\\python.exe',
    version: '3.11.9',
    major: 3,
    minor: 11,
    patch: 9,
    arch: 'x86',
    source: 'system-py'
  }
  assert.equal(evaluatePythonCandidates([only32bit]).status, 'incompatible')

  const sys312: PythonCandidate = {
    path: 'C:\\Python312\\python.exe',
    version: '3.12.4',
    major: 3,
    minor: 12,
    patch: 4,
    arch: 'x64',
    source: 'system-path'
  }
  const sys311: PythonCandidate = {
    path: 'C:\\Python311\\python.exe',
    version: '3.11.8',
    major: 3,
    minor: 11,
    patch: 8,
    arch: 'x64',
    source: 'system-py'
  }
  const venv311: PythonCandidate = {
    path: 'C:\\AppData\\Jarvis\\clone\\venv\\Scripts\\python.exe',
    version: '3.11.18',
    major: 3,
    minor: 11,
    patch: 18,
    arch: 'x64',
    source: 'jarvis-venv'
  }
  const best = evaluatePythonCandidates([only314, sys312, sys311, venv311])
  assert.equal(best.status, 'ok')
  assert.equal(best.compatible?.path, venv311.path)
  assert.equal(evaluatePythonCandidates([sys312, sys311]).compatible?.path, sys311.path)
})

test('assets-check validates files and skips complete resources in temp dir', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-assets-test-'))
  try {
    const jhDef = CATALOG.find((d) => d.id === 'jarvis-high')!
    const onnxPath = join(tmp, 'models', 'tts', 'voices', 'jarvis-high.onnx')
    const jsonPath = join(tmp, 'models', 'tts', 'voices', 'jarvis-high.onnx.json')
    mkdirSync(join(tmp, 'models', 'tts', 'voices'), { recursive: true })

    assert.equal(isAssetInstalled(tmp, jhDef), false)

    // Corrupt / truncated files fail validation
    writeFileSync(onnxPath, Buffer.alloc(1024))
    writeFileSync(jsonPath, '{bad json')
    assert.equal(isFileValid(onnxPath), false)
    assert.equal(isFileValid(jsonPath), false)
    assert.equal(isAssetInstalled(tmp, jhDef), false)

    // Valid onnx + valid json -> installed (skipped)
    writeFileSync(onnxPath, Buffer.alloc(120_000))
    writeFileSync(jsonPath, JSON.stringify({ audio: { sample_rate: 22050 } }))
    assert.equal(isAssetInstalled(tmp, jhDef), true)

    // Archive dir empty -> false, populated -> true
    const wakeDef = CATALOG.find((d) => d.id === 'wake-ru-zipformer')!
    const wakeDir = join(tmp, 'models', wakeDef.check)
    mkdirSync(wakeDir, { recursive: true })
    assert.equal(isAssetInstalled(tmp, wakeDef), false)
    writeFileSync(join(wakeDir, 'tokens.txt'), 'a 0\n')
    assert.equal(isAssetInstalled(tmp, wakeDef), true)

    // Packaged mode strictly ignores dev checkout for F5
    const devFake = (rel: string) => (rel === 'voice/f5_ru/model_v2.safetensors' ? join(tmp, 'dev', 'voice', 'f5_ru', 'model_v2.safetensors') : null)
    mkdirSync(join(tmp, 'dev', 'voice', '.venv', 'Scripts'), { recursive: true })
    mkdirSync(join(tmp, 'dev', 'voice', 'f5_ru'), { recursive: true })
    mkdirSync(join(tmp, 'dev', 'voice', 'ref'), { recursive: true })
    writeFileSync(join(tmp, 'dev', 'voice', 'f5_server.py'), '# fake')
    writeFileSync(join(tmp, 'dev', 'voice', '.venv', 'Scripts', 'python.exe'), 'fake')
    assert.equal(isF5Installed(tmp, { packaged: false, resolveBundled: devFake }), false)
    writeFileSync(join(tmp, 'dev', 'voice', 'f5_ru', 'vocab.txt'), 'a\n')
    writeFileSync(join(tmp, 'dev', 'voice', 'ref', 'ref_01.wav'), Buffer.alloc(64))
    assert.equal(isF5Installed(tmp, { packaged: true, resolveBundled: devFake }), false)
    assert.equal(isF5Installed(tmp, { packaged: false, resolveBundled: devFake }), true)

    // Complete AppData clone layout with exact checkpoint size passes even in packaged mode
    const clone = join(tmp, 'clone')
    mkdirSync(join(clone, 'f5_ru'), { recursive: true })
    mkdirSync(join(clone, 'venv', 'Scripts'), { recursive: true })
    writeFileSync(join(clone, '.f5-installed.json'), '{"version":2}')
    writeFileSync(join(clone, 'f5_server.py'), '# ok')
    writeFileSync(join(clone, 'venv', 'Scripts', 'python.exe'), 'ok')
    // Avoid allocating 1.3 GB in test: check missing/wrong-size fails first
    writeFileSync(join(clone, 'f5_ru', 'model_v2.safetensors'), Buffer.alloc(100))
    assert.equal(isF5Installed(tmp, { packaged: true }), false)
    assert.ok(F5_MODEL_BYTES > 1_000_000_000)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('detectPythonAsync returns valid PythonStatus without throwing', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-py-async-'))
  try {
    const st = await detectPythonAsync(tmp)
    assert.ok(st.status === 'ok' || st.status === 'missing' || st.status === 'incompatible')
    assert.equal(st.minVersion, '3.10')
    assert.equal(st.maxVersion, '3.12')
    assert.ok(Array.isArray(st.found))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
