import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: new URL('./fixtures/electron-stub.mjs', import.meta.url).href, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('electron-stub.mjs')) {
      return {
        format: 'commonjs',
        source: 'module.exports = { app: { getPath: () => "" }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };',
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

const { JarvisMcp } = await import('../src/main/mcp/index.ts')
const { MemoryStore, RoutineStore } = await import('../src/main/store.ts')
const { JARVIS_PROMPT } = await import('../src/main/agent-prompt.ts')

const tmp = mkdtempSync(join(tmpdir(), 'jarvis-mcp-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

test('JarvisMcp enforces auth, matches JARVIS_PROMPT tools, and executes state/system tools', async () => {
  const mcp = new JarvisMcp({
    settings: () => ({} as any),
    win: {
      call: async (cmd: string) => (cmd === 'clipboard_get' ? 'hello-clip' : cmd === 'volume' ? { level: 55, muted: false } : 'ok')
    } as any,
    tmpDir: join(tmp, 'tmp'),
    memory: new MemoryStore(tmp),
    routines: new RoutineStore(tmp),
    say: async () => {},
    highlight: () => {},
    clearHighlight: () => {},
    ask: async () => 'yes',
    runRoutine: async () => 'ran',
    isVision: () => false,
    askVision: async () => '',
    confirmControl: async () => true
  })

  await mcp.start()
  try {
    const r401 = await fetch(mcp.url, { method: 'POST', body: '{}' })
    assert.equal(r401.status, 401)
    const r404 = await fetch(`http://127.0.0.1:${mcp.port}/nope`, { headers: { authorization: 'Bearer ' + mcp.token } })
    assert.equal(r404.status, 404)

    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const r = await fetch(mcp.url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + mcp.token,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      assert.equal(r.status, 200)
      const ct = r.headers.get('content-type') || ''
      const txt = await r.text()
      if (ct.includes('text/event-stream')) {
        const line = txt.split(/\r?\n/).find((l) => l.startsWith('data: '))
        return JSON.parse(line!.slice(6))
      }
      return JSON.parse(txt)
    }

    const listRes = await rpc('tools/list')
    const names = new Set<string>((listRes.result?.tools ?? []).map((t: any) => t.name))
    assert.ok(names.size >= 30)
    assert.equal(names.has('screenshot'), false)
    assert.equal(names.has('screen'), true)

    const mentioned = [...new Set([...JARVIS_PROMPT.matchAll(/\bjarvis_([a-z0-9_]+)\b/g)].map((m) => m[1]))].filter((n) => n !== '*')
    const missingInMcp = mentioned.filter((n) => !names.has(n))
    assert.deepEqual(missingInMcp, [], 'JARVIS_PROMPT mentions missing MCP tools: ' + missingInMcp.join(', '))

    const rem = await rpc('tools/call', { name: 'remember', arguments: { fact: 'User loves TypeScript' } })
    const idMatch = /\[([^\]]+)\]/.exec(rem.result.content[0].text)
    assert.ok(idMatch)
    const rec = await rpc('tools/call', { name: 'recall', arguments: { query: 'TypeScript' } })
    assert.match(rec.result.content[0].text, /User loves TypeScript/)
    await rpc('tools/call', { name: 'forget', arguments: { id: idMatch[1] } })

    await rpc('tools/call', { name: 'routine_save', arguments: { name: 'Morning', phrases: ['good morning'], steps: [{ type: 'wait', ms: 10 }] } })
    const rl = await rpc('tools/call', { name: 'routine_list', arguments: {} })
    assert.match(rl.result.content[0].text, /Morning/)
    const rr = await rpc('tools/call', { name: 'routine_run', arguments: { name: 'Morning' } })
    assert.equal(rr.result.content[0].text, 'ran')
    await rpc('tools/call', { name: 'routine_delete', arguments: { name: 'Morning' } })

    const clip = await rpc('tools/call', { name: 'clipboard_get', arguments: {} })
    assert.equal(clip.result.content[0].text, 'hello-clip')
    const vol = await rpc('tools/call', { name: 'volume', arguments: { action: 'get' } })
    assert.match(vol.result.content[0].text, /55%/)
  } finally {
    mcp.stop()
  }
})
