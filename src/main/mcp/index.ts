import { createServer, IncomingMessage, Server } from 'http'
import { randomBytes } from 'crypto'
import { mkdirSync } from 'fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { z } from 'zod'
import type { ExpectReply, HighlightTarget, Routine, Settings } from '../../shared/types'
import type { MemoryStore, RoutineStore } from '../store'
import type { WinBridge } from '../win'
import { Computer } from '../computer'
import { err, text, targetSchema, type ToolContext } from './shared'
import { registerVoiceTools } from './voice'
import { registerComputerTools } from './computer'
import { registerDocTools } from './docs'
import { registerStateTools, toSteps } from './state'

export { toSteps }

export interface Hub {
  settings(): Settings
  win: WinBridge
  tmpDir: string
  memory: MemoryStore
  routines: RoutineStore
  say(text: string, highlights?: HighlightTarget[], opts?: { silent?: boolean; expectReply?: ExpectReply }): Promise<void>
  highlight(targets: HighlightTarget[], ttlMs?: number): void
  clearHighlight(): void
  ask(question: string, options?: string[], timeoutSec?: number): Promise<string>
  runRoutine(r: Routine): Promise<string>
  isVision(): boolean
  askVision(jpeg: Buffer, question: string): Promise<string>
  confirmControl(what: string): Promise<boolean>
  controlVoiceEngine?(action: 'reload' | 'unload'): Promise<string>
}

export class JarvisMcp implements ToolContext {
  readonly token = randomBytes(24).toString('hex')
  private http: Server | null = null
  port = 0
  readonly computer: Computer
  lastApp = ''
  lastWindow = 0

  constructor(readonly hub: Hub) {
    this.computer = new Computer({
      win: hub.win,
      tmpDir: hub.tmpDir,
      highlight: (t, ttl) => hub.highlight(t, ttl),
      askVision: (jpeg, q) => hub.askVision(jpeg, q)
    })
  }

  get url() {
    return `http://127.0.0.1:${this.port}/mcp`
  }

  newTask() {
    this.computer.reset()
    this.lastApp = ''
    this.lastWindow = 0
  }

  async start() {
    mkdirSync(this.hub.tmpDir, { recursive: true })
    this.http = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(401).end()
        return
      }
      if (req.url !== '/mcp') {
        res.writeHead(404).end()
        return
      }
      try {
        const body = req.method === 'POST' ? await readBody(req) : undefined
        const server = this.buildServer()
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
        res.on('close', () => {
          transport.close()
          server.close()
        })
        await server.connect(transport)
        await transport.handleRequest(req, res, body)
      } catch (e) {
        console.error('[mcp] request failed', e)
        if (!res.headersSent) res.writeHead(500).end()
      }
    })
    await new Promise<void>((r) => this.http!.listen(0, '127.0.0.1', () => r()))
    this.port = (this.http!.address() as any).port
  }

  stop() {
    this.http?.close()
  }

  async resolveTargets(targets: z.infer<typeof targetSchema>[]): Promise<HighlightTarget[]> {
    const c = this.computer
    const out: HighlightTarget[] = []
    let scan = c.last
    for (const t of targets) {
      if (t.mark !== undefined) {
        const m = c.markById(t.mark)
        if (m) out.push({ x: m.x, y: m.y, w: m.w, h: m.h, label: t.label ?? m.text.slice(0, 40), shape: t.shape })
        continue
      }
      if (t.find) {
        if (!scan || Date.now() - scan.at > 2500) scan = await c.scan({})
        const r = c.find(t.find, scan, true)[0]
        if (r && r.score >= 0.72) out.push({ ...r.rect, label: t.label, shape: t.shape })
        continue
      }
      if (t.x !== undefined && t.y !== undefined) out.push({ x: t.x, y: t.y, w: t.w ?? 60, h: t.h ?? 40, label: t.label, shape: t.shape })
    }
    return out
  }

  async consent() {
    if (await this.hub.confirmControl('control the computer')) return null
    return err('The user declined permission to see/control the computer. Do not retry; tell the user (jarvis_say) and finish.')
  }

  loop(tool: string, args: unknown, isAction: boolean) {
    const msg = this.computer.guard(tool, args, isAction)
    return msg ? err(msg) : null
  }

  async result(summary: string, observe: boolean | undefined, settle = 450) {
    if (observe === false) return text(summary)
    const prev = this.computer.last
    try {
      const diff = await this.computer.observe(prev, settle)
      return text(`${summary}\n${diff}`)
    } catch (e: any) {
      return text(`${summary}\n(could not observe the result: ${e?.message || e})`)
    }
  }

  private buildServer() {
    const s = new McpServer({ name: 'jarvis', version: '2.0.0' })
    registerVoiceTools(s, this)
    registerComputerTools(s, this)
    registerDocTools(s, this)
    registerStateTools(s, this)
    return s
  }
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw ? JSON.parse(raw) : undefined)
      } catch (e) {
        reject(e)
      }
    })
    req.on('error', reject)
  })
}
