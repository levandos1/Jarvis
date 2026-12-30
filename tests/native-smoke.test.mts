import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const exe = resolve('resources/native/jarvis-native.exe')

test('jarvis-native.exe handles flat JSON commands, errors, and clean EOF', { skip: !existsSync(exe) }, async () => {
  const proc = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map<number, (msg: any) => void>()
  let buf = ''
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.id === 0) continue // ready banner / malformed JSON error
      pending.get(msg.id)?.(msg)
      pending.delete(msg.id)
    }
  })

  const call = (id: number, cmd: string, args: Record<string, unknown> = {}) =>
    new Promise<any>((resolveCall, rejectCall) => {
      const t = setTimeout(() => rejectCall(new Error(`native timeout on ${cmd}`)), 15_000)
      pending.set(id, (msg) => {
        clearTimeout(t)
        resolveCall(msg)
      })
      proc.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n')
    })

  const exitPromise = new Promise<number | null>((r) => proc.once('exit', (code) => r(code)))

  try {
    // Malformed JSON must not kill the process
    proc.stdin.write('{not valid json\n')
    const [ping, langs, wins, fg, appsNoInst, volGet, volApps, clip, unk, badHwnd, noPath, oldCmd] = await Promise.all([
      call(1, 'ping'),
      call(2, 'ocr_langs'),
      call(3, 'list_windows'),
      call(4, 'foreground'),
      call(5, 'list_apps', { installed: false }),
      call(6, 'volume', { action: 'get' }),
      call(7, 'volume', { action: 'apps' }),
      call(8, 'clipboard_get'),
      call(9, 'no_such_command'),
      call(10, 'get_window_state', { hwnd: 999999999 }),
      call(11, 'screenshot', {}),
      call(12, 'ocr_window', {})
    ])

    assert.equal(ping.result, 'pong')
    assert.equal(typeof langs.result, 'string')
    assert.ok(Array.isArray(wins.result))
    assert.equal(typeof fg.result?.hwnd, 'number')
    assert.ok(Array.isArray(appsNoInst.result?.running))
    assert.deepEqual(appsNoInst.result?.installed, [])
    assert.equal(typeof volGet.result?.level, 'number')
    assert.equal(typeof volGet.result?.muted, 'boolean')
    assert.ok(Array.isArray(volApps.result))
    assert.equal(typeof clip.result, 'string')
    assert.equal(unk.ok, false)
    assert.equal(badHwnd.ok, false)
    assert.equal(noPath.ok, false)
    assert.match(String(noPath.error), /path/i)
    assert.equal(oldCmd.ok, false)

    proc.stdin.end()
    assert.equal(await exitPromise, 0)
  } finally {
    if (proc.exitCode === null) proc.kill()
  }
})
