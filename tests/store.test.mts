import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Stub electron so store.ts loads cleanly in pure Node tests
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: new URL('./fixtures/electron-stub.mjs', import.meta.url).href, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('electron-stub.mjs')) {
      return { format: 'commonjs', source: 'module.exports = { app: { getPath: () => "", isPackaged: false } };', shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

const { SettingsStore, RoutineStore, ThreadStore, MemoryStore } = await import('../src/main/store.ts')

const tmp = mkdtempSync(join(tmpdir(), 'jarvis-store-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

test('SettingsStore strips UTF-8 BOM, migrates xtts:jarvis -> f5:jarvis, and deep-merges nested objects', () => {
  const dir = join(tmp, 'settings')
  const store0 = new SettingsStore(dir)
  store0.set({ voiceRu: 'xtts:jarvis', customProvider: { enabled: true, name: 'Local', baseURL: 'http://127.0.0.1:1234', apiKey: 'k1', models: 'm1' } })
  // Prepend UTF-8 BOM manually to verify BOM stripping
  const raw = readFileSync(join(dir, 'settings.json'), 'utf8')
  writeFileSync(join(dir, 'settings.json'), '\uFEFF' + raw, 'utf8')

  const loaded = new SettingsStore(dir)
  assert.equal(loaded.get().voiceRu, 'f5:jarvis')
  assert.equal(loaded.get().customProvider.name, 'Local')
  assert.equal(loaded.get().customProvider.apiKey, 'k1')

  // Partial update preserves nested customProvider fields
  loaded.set({ customProvider: { ...loaded.get().customProvider, models: 'm2' }, freeBlocked: { 'opencode/a-free': 12345 } })
  assert.equal(loaded.get().customProvider.baseURL, 'http://127.0.0.1:1234')
  assert.equal(loaded.get().customProvider.models, 'm2')
  assert.equal(loaded.get().freeBlocked['opencode/a-free'], 12345)
})

test('RoutineStore and ThreadStore generate unique IDs within the same millisecond', () => {
  const dir = join(tmp, 'ids')
  const routines = new RoutineStore(dir)
  const rIds = new Set<string>()
  for (let i = 0; i < 20; i++) {
    const r = routines.save1({ name: `R${i}`, phrases: [`p${i}`], steps: [{ type: 'wait', ms: 100 }] })
    rIds.add(r.id)
  }
  assert.equal(rIds.size, 20)

  const threads = new ThreadStore(dir)
  const tIds = new Set<string>()
  for (let i = 0; i < 20; i++) {
    tIds.add(threads.add(`sess-${i}`, `T${i}`).id)
  }
  assert.equal(tIds.size, 20)
})

test('MemoryStore deduplicates case-insensitively and pins sort first', () => {
  const dir = join(tmp, 'mem')
  const mem = new MemoryStore(dir)
  const a = mem.add('User likes Rust')
  const aDup = mem.add('user likes rust')
  assert.equal(a.id, aDup.id)
  const b = mem.add('Prefers dark theme', ['ui'], true)
  assert.equal(mem.list()[0].id, b.id)
})
