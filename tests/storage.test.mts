import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  MIN_MIGRATION_MARGIN_BYTES,
  STORAGE_POINTER_FILE,
  STORAGE_REDIRECT_FILE,
  normalizeTargetDataDir,
  resolveStoragePath,
  rewriteVenvConfig,
  validateMigrationTarget,
  writeStoragePointer
} from '../src/main/storage.ts'
import { measureDataDirBytes, migrateStorageData } from '../src/main/storage-migrate.ts'

test('resolveStoragePath handles dev env, pointers, auto-portable, redirect, and default', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-storage-res-'))
  try {
    const exeDir = join(tmp, 'exe')
    const defaultAppData = join(tmp, 'appdata', 'Jarvis')
    mkdirSync(exeDir, { recursive: true })
    mkdirSync(defaultAppData, { recursive: true })

    // Default AppData
    assert.deepEqual(resolveStoragePath({ exeDir, defaultUserData: defaultAppData, isPackaged: true }), {
      dataDir: defaultAppData,
      mode: 'appdata'
    })

    // Dev env override
    assert.deepEqual(
      resolveStoragePath({ exeDir, defaultUserData: defaultAppData, isPackaged: false, envUserData: join(tmp, 'dev-ud') }),
      { dataDir: join(tmp, 'dev-ud'), mode: 'custom' }
    )

    // Auto-portable when data/ exists next to packaged exe
    mkdirSync(join(exeDir, 'data'), { recursive: true })
    assert.deepEqual(resolveStoragePath({ exeDir, defaultUserData: defaultAppData, isPackaged: true }), {
      dataDir: join(exeDir, 'data'),
      mode: 'portable'
    })
    rmSync(join(exeDir, 'data'), { recursive: true, force: true })

    // Pointer: portable
    writeFileSync(join(exeDir, STORAGE_POINTER_FILE), JSON.stringify({ mode: 'portable', dataDir: 'data' }))
    assert.deepEqual(resolveStoragePath({ exeDir, defaultUserData: defaultAppData, isPackaged: true }), {
      dataDir: join(exeDir, 'data'),
      mode: 'portable'
    })

    // Pointer: custom
    const customDir = join(tmp, 'custom-store')
    writeFileSync(join(exeDir, STORAGE_POINTER_FILE), JSON.stringify({ mode: 'custom', dataDir: customDir }))
    assert.deepEqual(resolveStoragePath({ exeDir, defaultUserData: defaultAppData, isPackaged: true }), {
      dataDir: customDir,
      mode: 'custom'
    })

    // Pointer: appdata with fallback redirect
    const redirectDir = join(tmp, 'redirect-store')
    writeFileSync(join(exeDir, STORAGE_POINTER_FILE), JSON.stringify({ mode: 'appdata' }))
    writeFileSync(join(defaultAppData, STORAGE_REDIRECT_FILE), JSON.stringify({ dataDir: redirectDir }))
    assert.deepEqual(resolveStoragePath({ exeDir, defaultUserData: defaultAppData, isPackaged: true }), {
      dataDir: redirectDir,
      mode: 'custom'
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('normalizeTargetDataDir creates Jarvis subfolder or data inside exeDir', () => {
  assert.equal(normalizeTargetDataDir('E:\\', 'C:\\Users\\Test\\AppData\\Local\\Programs\\Jarvis'), 'E:\\Jarvis')
  assert.equal(normalizeTargetDataDir('D:\\Apps', 'C:\\Apps\\Jarvis'), 'D:\\Apps\\Jarvis')
  assert.equal(normalizeTargetDataDir('D:\\Jarvis', 'C:\\Apps\\Jarvis'), 'D:\\Jarvis')
  assert.equal(normalizeTargetDataDir('E:\\Jarvis', 'E:\\Jarvis'), 'E:\\Jarvis\\data')
  assert.equal(normalizeTargetDataDir('E:\\Jarvis\\data', 'E:\\Jarvis'), 'E:\\Jarvis\\data')
})

test('validateMigrationTarget rejects same, nested, parent, and low space', () => {
  assert.deepEqual(validateMigrationTarget('E:\\Jarvis\\data', 'E:\\Jarvis\\data', 100, 1e12), {
    ok: false,
    error: 'TARGET_SAME'
  })
  assert.deepEqual(validateMigrationTarget('E:\\Jarvis\\data', 'E:\\Jarvis\\data\\sub', 100, 1e12), {
    ok: false,
    error: 'TARGET_INSIDE_CURRENT'
  })
  assert.deepEqual(validateMigrationTarget('E:\\Jarvis\\data', 'E:\\Jarvis', 100, 1e12), {
    ok: false,
    error: 'CURRENT_INSIDE_TARGET'
  })
  assert.deepEqual(validateMigrationTarget('E:\\A', 'E:\\B', 1000, MIN_MIGRATION_MARGIN_BYTES), {
    ok: false,
    error: 'INSUFFICIENT_SPACE'
  })
  assert.deepEqual(validateMigrationTarget('E:\\A', 'E:\\B', 1000, 1e12), { ok: true })
})

test('rewriteVenvConfig updates portable home path and leaves system python untouched', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-venv-test-'))
  try {
    const oldDir = join(tmp, 'old')
    const newDir = join(tmp, 'new')
    mkdirSync(join(newDir, 'clone', 'venv'), { recursive: true })
    const cfgPath = join(newDir, 'clone', 'venv', 'pyvenv.cfg')
    writeFileSync(cfgPath, `home = ${oldDir}\\clone\\.python\\cpython-3.11\nversion = 3.11.18\n`, 'utf8')
    assert.equal(rewriteVenvConfig(oldDir, newDir), true)
    const updated = readFileSync(cfgPath, 'utf8')
    assert.ok(updated.includes(`${newDir}\\clone\\.python\\cpython-3.11`))
    assert.equal(rewriteVenvConfig(oldDir, newDir), false)

    writeFileSync(cfgPath, 'home = C:\\Python311\nversion = 3.11.9\n', 'utf8')
    assert.equal(rewriteVenvConfig(oldDir, newDir), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('migrateStorageData copies data, skips transient caches, writes pointer, and rolls back on failure', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-migrate-test-'))
  try {
    const exeDir = join(tmp, 'exe')
    const defaultAppData = join(tmp, 'appdata', 'Jarvis')
    const oldDir = join(tmp, 'old-data')
    const newDir = join(tmp, 'new-data')
    mkdirSync(exeDir, { recursive: true })
    mkdirSync(join(oldDir, 'models', 'tts'), { recursive: true })
    mkdirSync(join(oldDir, 'Cache'), { recursive: true })
    mkdirSync(join(oldDir, 'clone', 'venv'), { recursive: true })
    writeFileSync(join(oldDir, 'settings.json'), '{"voiceEn":"jarvis-high"}', 'utf8')
    writeFileSync(join(oldDir, 'models', 'tts', 'voice.onnx'), Buffer.alloc(4096, 7))
    writeFileSync(join(oldDir, 'Cache', 'junk.bin'), Buffer.alloc(8192, 1))
    writeFileSync(join(oldDir, 'clone', 'venv', 'pyvenv.cfg'), `home = ${oldDir}\\clone\\.python\\3.11\n`, 'utf8')

    // Transient Cache excluded from measurement
    assert.equal(measureDataDirBytes(oldDir) < 8192, true)

    const events: string[] = []
    const res = await migrateStorageData({
      oldDir,
      newDir,
      exeDir,
      defaultUserData: defaultAppData,
      onProgress: (p) => events.push(p.phase)
    })
    assert.equal(res.mode, 'custom')
    assert.equal(res.via, 'exe')
    assert.equal(existsSync(join(newDir, 'settings.json')), true)
    assert.equal(existsSync(join(newDir, 'models', 'tts', 'voice.onnx')), true)
    assert.equal(existsSync(join(newDir, 'Cache')), false, 'transient Cache must be skipped')
    assert.ok(readFileSync(join(newDir, 'clone', 'venv', 'pyvenv.cfg'), 'utf8').includes(`${newDir}\\clone\\.python\\3.11`))
    assert.ok(events.includes('preparing'))
    assert.ok(events.includes('copying'))
    assert.ok(events.includes('verifying'))
    assert.ok(events.includes('restarting'))

    // Verify pointer resolves back to newDir
    assert.equal(resolveStoragePath({ exeDir, defaultUserData: defaultAppData, isPackaged: true }).dataDir, newDir)

    // writeStoragePointer back to portable inside exeDir
    const portableTarget = join(exeDir, 'data')
    const pRes = writeStoragePointer(exeDir, defaultAppData, portableTarget)
    assert.equal(pRes.mode, 'portable')
    assert.deepEqual(JSON.parse(readFileSync(join(exeDir, STORAGE_POINTER_FILE), 'utf8')), {
      mode: 'portable',
      dataDir: 'data'
    })

    // Invalid nested move rejects without corrupting source
    await assert.rejects(
      migrateStorageData({
        oldDir,
        newDir: join(oldDir, 'nested'),
        exeDir,
        defaultUserData: defaultAppData
      }),
      /TARGET_INSIDE_CURRENT/
    )
    assert.equal(existsSync(join(oldDir, 'settings.json')), true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
