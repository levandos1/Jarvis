import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  STORAGE_POINTER_FILE,
  STORAGE_REDIRECT_FILE,
  migratePortableConfigsToAppData,
  normalizeTargetAppDir,
  resolveConfigDir,
  resolveStoragePath,
  rewriteVenvConfig,
  validateAppMoveTarget
} from '../src/main/storage.ts'
import { buildPostQuitAppMoveScript, measureAppFolderBytes, measureAppFolderBytesAsync, migrateAppFolder } from '../src/main/storage-migrate.ts'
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

test('buildPostQuitAppMoveScript releases CWD/handles, uses long-path rmdir fallback, and logs', () => {
  const ps = buildPostQuitAppMoveScript({ pid: 4242, dataInsideOldApp: true, oldDataIsAppData: false })
  assert.match(ps, /Set-Location -LiteralPath \$env:TEMP/)
  assert.match(ps, /Stop-OldHandles/)
  assert.match(ps, /Remove-DirRobust/)
  assert.match(ps, /rmdir \/s \/q/)
  assert.match(ps, /\$i -lt 20/)
  assert.match(ps, /jarvis-app-move\.log/)
  assert.match(ps, /Is-UnderOld/)
  assert.doesNotMatch(ps, /Remove-DirRobust \$oldData\b/)

  const psExternal = buildPostQuitAppMoveScript({ pid: 4242, dataInsideOldApp: false, oldDataIsAppData: false })
  assert.match(psExternal, /Remove-DirRobust \$oldData\b/)
  const psAppData = buildPostQuitAppMoveScript({ pid: 4242, dataInsideOldApp: false, oldDataIsAppData: true })
  assert.match(psAppData, /'models', 'clone', 'tmp'/)
})
