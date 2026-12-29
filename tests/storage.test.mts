import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  MIN_MIGRATION_MARGIN_BYTES,
  STORAGE_POINTER_FILE,
  STORAGE_REDIRECT_FILE,
  migratePortableConfigsToAppData,
  normalizeTargetAppDir,
  normalizeTargetDataDir,
  resolveConfigDir,
  resolveStoragePath,
  rewriteVenvConfig,
  validateAppMoveTarget,
  validateMigrationTarget,
  writeStoragePointer
} from '../src/main/storage.ts'
import { measureAppFolderBytes, measureAppFolderBytesAsync, measureDataDirBytes, migrateAppFolder, migrateStorageData } from '../src/main/storage-migrate.ts'
import { computeBannerProgress } from '../src/shared/progress.ts'
import type { ModelAsset, SetupProgress } from '../src/shared/types.ts'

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

test('normalizeTargetAppDir and validateAppMoveTarget handle whole-app moves', () => {
  assert.equal(normalizeTargetAppDir('E:\\'), 'E:\\Jarvis')
  assert.equal(normalizeTargetAppDir('D:\\Apps'), 'D:\\Apps\\Jarvis')
  assert.equal(normalizeTargetAppDir('D:\\Jarvis'), 'D:\\Jarvis')
  assert.deepEqual(validateAppMoveTarget('E:\\Jarvis', 'E:\\Jarvis\\data', 'E:\\Jarvis', 100, 1e12), {
    ok: false,
    error: 'TARGET_SAME'
  })
  assert.deepEqual(validateAppMoveTarget('E:\\Jarvis', 'E:\\Jarvis\\data', 'E:\\Jarvis\\sub', 100, 1e12), {
    ok: false,
    error: 'TARGET_INSIDE_CURRENT'
  })
  assert.deepEqual(validateAppMoveTarget('E:\\Jarvis', 'E:\\Jarvis\\data', 'E:\\', 100, 1e12), {
    ok: false,
    error: 'CURRENT_INSIDE_TARGET'
  })
  assert.deepEqual(validateAppMoveTarget('E:\\Jarvis', 'E:\\Jarvis\\data', 'D:\\Jarvis', 1000, 1e12), { ok: true })
})

test('migrateAppFolder moves exe, resources, and data into portable Jarvis folder', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-app-move-'))
  try {
    const oldApp = join(tmp, 'old', 'Jarvis')
    const oldData = join(oldApp, 'data')
    const newApp = join(tmp, 'new', 'Jarvis')
    mkdirSync(join(oldApp, 'resources'), { recursive: true })
    mkdirSync(join(oldData, 'models'), { recursive: true })
    mkdirSync(join(oldData, 'Cache'), { recursive: true })
    writeFileSync(join(oldApp, 'Jarvis.exe'), 'fake-exe', 'utf8')
    writeFileSync(join(oldApp, 'resources', 'app-update.yml'), 'provider: github\n', 'utf8')
    writeFileSync(join(oldApp, STORAGE_POINTER_FILE), '{"mode":"portable","dataDir":"data"}', 'utf8')
    writeFileSync(join(oldData, 'settings.json'), '{"voiceEn":"jarvis-high"}', 'utf8')
    writeFileSync(join(oldData, 'models', 'test.onnx'), Buffer.alloc(2048, 3))
    writeFileSync(join(oldData, 'Cache', 'trash.bin'), Buffer.alloc(4096, 1))

    const res = await migrateAppFolder({ appDir: oldApp, oldDataDir: oldData, newAppDir: newApp })
    assert.equal(res.newAppDir, newApp)
    assert.equal(res.newDataDir, join(newApp, 'data'))
    assert.equal(existsSync(join(newApp, 'Jarvis.exe')), true)
    assert.equal(existsSync(join(newApp, 'resources', 'app-update.yml')), true)
    assert.equal(existsSync(join(newApp, 'data', 'settings.json')), false, 'configs stay in AppData')
    assert.equal(existsSync(join(newApp, 'data', 'models', 'test.onnx')), true)
    assert.equal(existsSync(join(newApp, 'data', 'Cache')), false)
    assert.deepEqual(JSON.parse(readFileSync(join(newApp, STORAGE_POINTER_FILE), 'utf8')), {
      mode: 'portable',
      dataDir: 'data'
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('resolveConfigDir always uses defaultAppData when packaged and honors env in dev', () => {
  assert.equal(
    resolveConfigDir({ defaultAppData: 'C:\\Users\\Test\\AppData\\Roaming\\Jarvis', isPackaged: true, envUserData: 'E:\\dev' }),
    'C:\\Users\\Test\\AppData\\Roaming\\Jarvis'
  )
  assert.equal(
    resolveConfigDir({ defaultAppData: 'C:\\Users\\Test\\AppData\\Roaming\\Jarvis', isPackaged: false, envUserData: 'E:\\dev' }),
    'E:\\dev'
  )
  assert.equal(
    resolveConfigDir({ defaultAppData: 'C:\\Users\\Test\\AppData\\Roaming\\Jarvis', isPackaged: false }),
    'C:\\Users\\Test\\AppData\\Roaming\\Jarvis'
  )
})

test('migratePortableConfigsToAppData moves configs without overwriting existing AppData or touching models', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-cfg-migrate-'))
  try {
    const portable = join(tmp, 'portable-data')
    const appData = join(tmp, 'appdata-jarvis')
    mkdirSync(join(portable, 'opencode', 'data'), { recursive: true })
    mkdirSync(join(portable, 'models'), { recursive: true })
    mkdirSync(join(portable, 'clone'), { recursive: true })
    mkdirSync(appData, { recursive: true })
    writeFileSync(join(portable, 'settings.json'), '{"theme":"light"}', 'utf8')
    writeFileSync(join(portable, 'memory.json'), '[{"id":"1","text":"old"}]', 'utf8')
    writeFileSync(join(portable, 'routines.json'), '[]', 'utf8')
    writeFileSync(join(portable, 'threads.json'), '{"threads":[],"currentId":""}', 'utf8')
    writeFileSync(join(portable, 'opencode', 'data', 'db.json'), '{"ok":true}', 'utf8')
    writeFileSync(join(portable, 'models', 'vad.onnx'), 'vad-data', 'utf8')
    writeFileSync(join(portable, 'clone', 'model.safetensors'), 'f5-data', 'utf8')

    // Pre-existing AppData memory.json must NOT be overwritten
    writeFileSync(join(appData, 'memory.json'), '[{"id":"2","text":"keep-me"}]', 'utf8')

    // No-op when source === target
    assert.deepEqual(migratePortableConfigsToAppData(appData, appData), [])

    const moved = migratePortableConfigsToAppData(portable, appData)
    assert.deepEqual(moved.sort(), ['opencode', 'routines.json', 'settings.json', 'threads.json'])
    assert.equal(readFileSync(join(appData, 'settings.json'), 'utf8'), '{"theme":"light"}')
    assert.equal(readFileSync(join(appData, 'memory.json'), 'utf8'), '[{"id":"2","text":"keep-me"}]')
    assert.equal(existsSync(join(appData, 'opencode', 'data', 'db.json')), true)
    assert.equal(existsSync(join(portable, 'settings.json')), false)
    assert.equal(existsSync(join(portable, 'opencode')), false)
    assert.equal(existsSync(join(portable, 'memory.json')), true, 'skipped conflict stays untouched')
    assert.equal(existsSync(join(portable, 'models', 'vad.onnx')), true, 'heavy models stay in portable')
    assert.equal(existsSync(join(portable, 'clone', 'model.safetensors')), true, 'F5 runtime stays in portable')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('migrateAppFolder and measureAppFolderBytes keep only heavy dirs when oldDataDir === configDir', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-split-move-'))
  try {
    const oldApp = join(tmp, 'old-app', 'Jarvis')
    const appData = join(tmp, 'appdata', 'Jarvis')
    const newApp = join(tmp, 'new-app', 'Jarvis')
    mkdirSync(oldApp, { recursive: true })
    mkdirSync(join(appData, 'models'), { recursive: true })
    mkdirSync(join(appData, 'clone'), { recursive: true })
    mkdirSync(join(appData, 'opencode'), { recursive: true })
    writeFileSync(join(oldApp, 'Jarvis.exe'), Buffer.alloc(1024, 1))
    writeFileSync(join(appData, 'models', 'm.onnx'), Buffer.alloc(2048, 2))
    writeFileSync(join(appData, 'clone', 'c.bin'), Buffer.alloc(512, 3))
    writeFileSync(join(appData, 'settings.json'), Buffer.alloc(4096, 4))
    writeFileSync(join(appData, 'memory.json'), '[]', 'utf8')
    writeFileSync(join(appData, 'opencode', 'auth.json'), Buffer.alloc(4096, 5))

    const measured = measureAppFolderBytes(oldApp, appData, appData)
    assert.equal(measured, 1024 + 2048 + 512)
    assert.equal(await measureAppFolderBytesAsync(oldApp, appData, appData), measured)
    assert.equal(await measureAppFolderBytesAsync(oldApp, join(appData, 'models')), measureAppFolderBytes(oldApp, join(appData, 'models')))

    assert.deepEqual(validateAppMoveTarget(oldApp, appData, appData, 100, 1e12, appData), {
      ok: false,
      error: 'TARGET_SAME'
    })
    assert.deepEqual(validateAppMoveTarget(oldApp, appData, join(appData, 'nested'), 100, 1e12, appData), {
      ok: false,
      error: 'TARGET_INSIDE_CURRENT'
    })

    const res = await migrateAppFolder({ appDir: oldApp, oldDataDir: appData, newAppDir: newApp, configDir: appData })
    assert.equal(existsSync(join(res.newDataDir, 'models', 'm.onnx')), true)
    assert.equal(existsSync(join(res.newDataDir, 'clone', 'c.bin')), true)
    assert.equal(existsSync(join(res.newDataDir, 'settings.json')), false)
    assert.equal(existsSync(join(res.newDataDir, 'memory.json')), false)
    assert.equal(existsSync(join(res.newDataDir, 'opencode')), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('computeBannerProgress matches active asset percent instead of weighted total', () => {
  const assets: ModelAsset[] = [
    { id: 'gigaam-ru', name: 'GigaAM v3 Russian', kind: 'stt', sizeMB: 156, required: true, installed: false },
    { id: 'f5-jarvis-voice', name: 'F5-TTS v2', kind: 'tts', sizeMB: 4500, required: true, installed: false }
  ]
  const progress: Record<string, SetupProgress> = {
    'gigaam-ru': { id: 'gigaam-ru', phase: 'downloading', received: 54, total: 100 }
  }
  const bp = computeBannerProgress(assets, progress)
  assert.ok(bp)
  assert.equal(bp.activeId, 'gigaam-ru')
  assert.equal(bp.pct, 54)
  assert.equal(bp.doneCount, 0)
  assert.equal(bp.totalCount, 2)
  assert.equal(computeBannerProgress(assets, {}), null)
})
