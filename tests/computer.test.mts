import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: new URL('./fixtures/electron-stub.mjs', import.meta.url).href, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('electron-stub.mjs')) {
      return { format: 'commonjs', source: 'module.exports = { nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };', shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

const { Computer } = await import('../src/main/computer.ts')

function makeComputer(callImpl: (cmd: string, args?: any) => Promise<any>) {
  return new Computer({
    win: { call: callImpl } as any,
    tmpDir: tmpdir(),
    highlight: () => {},
    askVision: async () => ''
  })
}

test('Computer epoch cancellation aborts in-flight checks and loop guard catches repeats', async () => {
  const c = makeComputer(async () => [])
  const ep = c.begin()
  assert.doesNotThrow(() => c.check(ep))
  c.cancel()
  assert.throws(() => c.check(ep), /cancelled/)

  // Loop guard triggers after repeating identical action
  assert.equal(c.guard('click_text', { text: 'OK' }, true), null)
  assert.equal(c.guard('click_text', { text: 'OK' }, true), null)
  const msg = c.guard('click_text', { text: 'OK' }, true)
  assert.equal(typeof msg, 'string')
  assert.match(msg!, /repeat|same|already|loop/i)

  c.reset()
  assert.equal(c.guard('click_text', { text: 'OK' }, true), null)
})

test('Computer waitFor resolves immediately when target window exists and respects cancel', async () => {
  const c = makeComputer(async (cmd) => {
    if (cmd === 'wait_window') {
      return { hwnd: 1, title: 'Notepad', process: 'notepad', x: 0, y: 0, w: 800, h: 600, focused: true, minimized: false }
    }
    return null
  })
  const ok = await c.waitFor({ window: 'notepad', timeoutSec: 2, epoch: c.begin() })
  assert.equal(ok.ok, true)
  assert.match(ok.detail, /Notepad/)

  const staleEp = c.begin()
  c.cancel()
  await assert.rejects(() => c.waitFor({ window: 'missing', timeoutSec: 2, epoch: staleEp }), /cancelled/)
})
