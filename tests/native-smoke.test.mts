import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const exe = resolve('resources/native/jarvis-native.exe')

test('jarvis-native.exe handles ping, ocr_langs, list_windows, volume get', { skip: !existsSync(exe) }, async () => {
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
      pending.get(msg.id)?.(msg)
      pending.delete(msg.id)
      if (pending.size === 0) proc.stdin.end()
    }
  })

  const call = (id: number, cmd: string, args: Record<string, unknown> = {}) =>
    new Promise<any>((resolveCall, rejectCall) => {
      const t = setTimeout(() => rejectCall(new Error(`native timeout on ${cmd}`)), 10_000)
      pending.set(id, (msg) => {
        clearTimeout(t)
        resolveCall(msg)
      })
      proc.stdin.write(JSON.stringify({ id, cmd, args }) + '\n')
    })

  const exitPromise = new Promise<number | null>((r) => proc.once('exit', (code) => r(code)))

  try {
    const [ping, langs, wins, vol] = await Promise.all([
      call(1, 'ping'),
      call(2, 'ocr_langs'),
      call(3, 'list_windows'),
      call(4, 'volume', { action: 'get' })
    ])
    assert.equal(ping.result, 'pong')
    assert.equal(typeof langs.result, 'string')
    assert.ok(Array.isArray(wins.result))
    assert.equal(typeof vol.result?.level, 'number')
    assert.equal(typeof vol.result?.muted, 'boolean')
    assert.equal(await exitPromise, 0)
  } finally {
    if (proc.exitCode === null) proc.kill()
  }
})
