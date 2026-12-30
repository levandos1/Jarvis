import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RoutineStep } from '../../shared/types'
import { text, err, type ToolContext } from './shared'

export const stepSchema = z.object({
  type: z.enum(['say', 'open', 'focus', 'click', 'type', 'keys', 'hold', 'scroll', 'move', 'wait', 'run', 'agent']),
  text: z.string().optional().describe('say/type: text; click: visible text to click (instead of x,y)'),
  target: z.string().optional().describe('open: app name, URL or file path; focus: window title or app'),
  command: z.string().optional().describe('run: PowerShell command'),
  keys: z.string().optional().describe('keys: e.g. "ctrl+shift+t", "ctrl+a delete"; hold: key(s) to hold'),
  ms: z.number().optional().describe('wait / hold: milliseconds'),
  x: z.number().optional().describe('click / move / scroll: screen x'),
  y: z.number().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  count: z.number().optional().describe('click: 2 = double-click'),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().optional().describe('scroll: wheel notches'),
  scan: z.boolean().optional().describe('keys / hold: hardware scan codes for games'),
  charDelay: z.number().optional().describe('type: ms between characters'),
  after: z.number().optional().describe('pause in ms after this step'),
  prompt: z.string().optional().describe('agent: natural-language sub-task')
})

export function toSteps(raw: z.infer<typeof stepSchema>[]): RoutineStep[] {
  const out: RoutineStep[] = []
  for (const s of raw) {
    const after = s.after ? { after: s.after } : {}
    switch (s.type) {
      case 'say': out.push({ type: 'say', text: s.text || '', ...after }); break
      case 'open': out.push({ type: 'open', target: s.target || '', ...after }); break
      case 'focus': out.push({ type: 'focus', target: s.target || s.text || '', ...after }); break
      case 'run': out.push({ type: 'run', command: s.command || '', ...after }); break
      case 'keys': out.push({ type: 'keys', keys: s.keys || '', ...(s.scan ? { scan: true } : {}), ...after }); break
      case 'type': out.push({ type: 'type', text: s.text || '', ...(s.charDelay ? { charDelay: s.charDelay } : {}), ...after }); break
      case 'wait': out.push({ type: 'wait', ms: s.ms ?? 500, ...after }); break
      case 'click': out.push({ type: 'click', ...(s.text ? { text: s.text } : { x: s.x ?? 0, y: s.y ?? 0 }), ...(s.button ? { button: s.button } : {}), ...(s.count ? { count: s.count } : {}), ...after }); break
      case 'move': out.push({ type: 'move', x: s.x ?? 0, y: s.y ?? 0, ...after }); break
      case 'scroll': out.push({ type: 'scroll', direction: s.direction ?? 'down', amount: s.amount ?? 5, ...(s.x !== undefined ? { x: s.x, y: s.y ?? 0 } : {}), ...after }); break
      case 'hold': out.push({ type: 'hold', keys: s.keys || 'w', ms: s.ms ?? 500, ...(s.scan ? { scan: true } : {}), ...after }); break
      case 'agent': out.push({ type: 'agent', prompt: s.prompt || '', ...after }); break
    }
  }
  return out
}

export function registerStateTools(s: McpServer, ctx: ToolContext) {
  const { hub: h } = ctx

  s.registerTool('clipboard_get', { description: 'Read the clipboard text.', inputSchema: {} }, async () => text(await h.win.call('clipboard_get')))
  s.registerTool(
    'clipboard_set',
    { description: 'Put text on the clipboard.', inputSchema: { text: z.string() } },
    async ({ text: t }) => {
      await h.win.call('clipboard_set', { text: t })
      return text('ok')
    }
  )

  s.registerTool(
    'remember',
    { description: 'Save a durable fact/preference about the user or their world to persistent memory.', inputSchema: { fact: z.string(), tags: z.array(z.string()).optional(), pinned: z.boolean().optional() } },
    async ({ fact, tags, pinned }) => {
      const m = h.memory.add(fact, tags ?? [], pinned ?? false)
      return text(`remembered [${m.id}]`)
    }
  )
  s.registerTool(
    'recall',
    { description: 'Search persistent memory.', inputSchema: { query: z.string() } },
    async ({ query }) => {
      const r = h.memory.search(query)
      return text(r.length ? r.map((m) => `[${m.id}] ${m.text}`).join('\n') : 'nothing found')
    }
  )
  s.registerTool(
    'forget',
    { description: 'Delete a memory by id (from jarvis_recall).', inputSchema: { id: z.string() } },
    async ({ id }) => {
      h.memory.delete(id)
      return text('forgotten')
    }
  )

  s.registerTool(
    'routine_save',
    {
      description:
        'Create or REPLACE a voice routine: when the user says one of `phrases` (after the wake word) the steps run instantly without the model. Re-saving an existing name edits it.',
      inputSchema: { name: z.string(), phrases: z.array(z.string()).min(1), steps: z.array(stepSchema).min(1) }
    },
    async ({ name, phrases, steps }) => {
      const r = h.routines.save1({ name, phrases, steps: toSteps(steps) })
      return text(`routine "${r.name}" saved with ${r.steps.length} steps; triggers: ${r.phrases.join(' | ')}`)
    }
  )
  s.registerTool('routine_list', { description: 'List all routines with their steps.', inputSchema: {} }, async () => {
    const l = h.routines.list()
    return text(l.length ? JSON.stringify(l.map((r) => ({ name: r.name, phrases: r.phrases, steps: r.steps })), null, 1) : 'no routines yet')
  })
  s.registerTool('routine_delete', { description: 'Delete a routine by name.', inputSchema: { name: z.string() } }, async ({ name }) =>
    text(h.routines.delete(name) ? 'deleted' : 'no such routine')
  )
  s.registerTool('routine_run', { description: 'Run a routine now by name.', inputSchema: { name: z.string() } }, async ({ name }) => {
    const r = h.routines.get(name)
    if (!r) return err('no such routine')
    return text(await h.runRoutine(r))
  })
}
