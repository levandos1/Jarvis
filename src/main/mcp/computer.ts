import { readFileSync, rmSync } from 'fs'
import { nativeImage } from 'electron'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { WinWindow } from '../win'
import { holdKeyWithRepeat } from '../routine-runner'
import { text, err, type ToolContext } from './shared'

const inputStepSchema = z.object({
  do: z.enum(['key', 'hold', 'key_down', 'key_up', 'type', 'wait', 'click', 'move', 'mouse_down', 'mouse_up', 'scroll', 'drag']),
  keys: z.string().optional().describe('key / hold / key_down / key_up: "w", "ctrl+c", "enter", "ctrl+a delete"'),
  ms: z.number().optional().describe('hold / wait duration in milliseconds'),
  text: z.string().optional().describe('type: the text to type'),
  target: z.string().optional().describe('click / move / scroll / drag start: visible on-screen text to point at (instead of x,y)'),
  x: z.number().optional(),
  y: z.number().optional(),
  to_x: z.number().optional(),
  to_y: z.number().optional(),
  to_target: z.string().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  count: z.number().optional().describe('click: 2 = double-click'),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().optional().describe('scroll: wheel notches'),
  modifiers: z.string().optional().describe('keys held during click/scroll/drag, e.g. "ctrl+shift"'),
  scan: z.boolean().optional().describe('send hardware scan codes (games)')
})

type Click = 'click' | 'double' | 'right' | 'hover'
type NWin = { id: number; hwnd: number; title: string; process: string; app: string; focused: boolean; minimized: boolean }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const MEDIA = /^(playpause|nexttrack|prevtrack|volumeup|volumedown|mute)$/i

export function registerComputerTools(s: McpServer, ctx: ToolContext) {
  const { hub: h, computer: c } = ctx

  // ---- seeing ----------------------------------------------------------
  s.registerTool(
    'screen',
    {
      description:
        'LOOK at the screen. Returns a numbered map of everything visible in the active window and on screen: accessibility elements (buttons, fields, links, tabs…) AND all on-screen text found by OCR — so it works in ANY app (browsers, games, Electron, custom UIs). Then act with jarvis_act (by number) or jarvis_click_text (by label).',
      inputSchema: { query: z.string().optional().describe('only list items whose text contains this'), image: z.boolean().optional() }
    },
    async ({ query, image }) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('screen', { query }, false)
      if (lp) return lp
      const scan = await c.scan({ keepShot: h.isVision() || !!image })
      const content: any[] = [{ type: 'text', text: c.digest(scan, { query }) + '\n(Numbers are stable: use them with jarvis_act. Coordinates are screen pixels.)' }]
      if (scan.shotPath) {
        let img = nativeImage.createFromPath(scan.shotPath)
        if (scan.screen.w > 1600) img = img.resize({ width: 1600 })
        content.push({ type: 'image', data: img.toJPEG(72).toString('base64'), mimeType: 'image/jpeg' })
        rmSync(scan.shotPath, { force: true })
      }
      return { content }
    }
  )

  s.registerTool(
    'ask_screen',
    {
      description:
        'Ask a vision model a question about what is on screen right now ("how many Robux are shown?", "which button looks like Play?", "is the page still loading?"). Slower (~10-20 s) but it truly SEES icons, images, charts and layout. Use when the text map is not enough.',
      inputSchema: { question: z.string() }
    },
    async ({ question }) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('ask_screen', { question }, false)
      if (lp) return lp
      try {
        const ans = await c.askScreen(question)
        return text(ans)
      } catch (e: any) {
        return err('Vision helper failed: ' + (e?.message || e) + '. Fall back to jarvis_screen text.')
      }
    }
  )

  s.registerTool(
    'windows',
    { description: 'List visible top-level windows (title, process, rect, focused).', inputSchema: {} },
    async () => {
      const w = await h.win.call<WinWindow[]>('windows')
      return text(w.map((x) => `${x.hwnd} ${x.process} "${x.title}" [${x.x},${x.y},${x.w},${x.h}]${x.focused ? ' FOCUSED' : ''}${x.minimized ? ' minimized' : ''}`).join('\n'))
    }
  )

  // ---- acting ----------------------------------------------------------
  s.registerTool(
    'act',
    {
      description:
        'Act on an item number from jarvis_screen: click (default), double_click, right_click, hover, or type (clicks the field, then types `text`; submit:true presses Enter). Returns what changed on screen, so you do NOT need another screenshot.',
      inputSchema: {
        id: z.number(),
        action: z.enum(['click', 'double_click', 'right_click', 'hover', 'type']).optional(),
        text: z.string().optional(),
        submit: z.boolean().optional(),
        replace: z.boolean().optional().describe('type: select all existing text first'),
        observe: z.boolean().optional().describe('default true — set false to skip the follow-up scan (faster)')
      }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('act', a, true)
      if (lp) return lp
      const ep = c.begin()
      const m = c.markById(a.id)
      if (!m) return err(`No item [${a.id}] in the last screen map. Call jarvis_screen again (items change as the screen changes).`)
      const kind: Click = a.action === 'double_click' ? 'double' : a.action === 'right_click' ? 'right' : a.action === 'hover' ? 'hover' : 'click'
      try {
        if (a.action === 'type') {
          c.check(ep)
          await c.clickAt(Math.round(m.x + Math.min(m.w - 4, Math.max(8, m.w / 2))), Math.round(m.y + m.h / 2), 'click')
          await sleep(160)
          c.check(ep)
          if (a.replace) await h.win.call('keys', { keys: 'ctrl+a' })
          c.check(ep)
          await c.enter(a.text ?? '')
          if (a.submit) {
            c.check(ep)
            await h.win.call('keys', { keys: 'enter' })
          }
          return ctx.result(`typed into [${m.id}] ${m.text.slice(0, 40)}${a.submit ? ' and pressed Enter' : ''}`, a.observe, a.submit ? 900 : 450)
        }
        c.check(ep)
        const how = await c.actOnMark(m, kind)
        return ctx.result(`${how} [${m.id}] ${m.type} "${m.text.slice(0, 50)}"`, a.observe, 600)
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )

  s.registerTool(
    'click_text',
    {
      description:
        'Find a visible label/text on screen (accessibility name or OCR) and click it — ONE call instead of screenshot+click. Works for tabs, links, buttons, menu entries, list items in any app. nth picks among duplicates (0 = best/topmost).',
      inputSchema: {
        text: z.string().describe('the visible text to click, as shown on screen'),
        action: z.enum(['click', 'double_click', 'right_click', 'hover']).optional(),
        nth: z.number().optional(),
        observe: z.boolean().optional()
      }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('click_text', a, true)
      if (lp) return lp
      const ep = c.begin()
      let scan = c.last && Date.now() - c.last.at < 1200 ? c.last : await c.scan({})
      let hits = c.find(a.text, scan, true).filter((x) => x.score >= 0.72)
      if (!hits.length) {
        scan = await c.scan({})
        hits = c.find(a.text, scan, true).filter((x) => x.score >= 0.72)
      }
      if (!hits.length) {
        const near = c.find(a.text, scan, true).slice(0, 5).map((x) => c.fmt(x.mark))
        return err(`"${a.text}" not found on screen.${near.length ? ' Closest items:\n' + near.join('\n') : ''}\nTry jarvis_screen to see what is there, scroll, or switch window/tab first.`)
      }
      const hit = hits[Math.min(a.nth ?? 0, hits.length - 1)]
      const kind: Click = a.action === 'double_click' ? 'double' : a.action === 'right_click' ? 'right' : a.action === 'hover' ? 'hover' : 'click'
      let how = 'clicked with mouse'
      try {
        c.check(ep)
        if (hit.mark.src === 'uia' && kind === 'click') how = await c.actOnMark(hit.mark, 'click')
        else await c.clickAt(Math.round(hit.rect.x + hit.rect.w / 2), Math.round(hit.rect.y + hit.rect.h / 2), kind)
      } catch (e: any) {
        return err(String(e?.message || e))
      }
      const extra = hits.length > 1 ? ` (${hits.length} matches; used #${Math.min(a.nth ?? 0, hits.length - 1)})` : ''
      return ctx.result(`${how} "${hit.mark.text.slice(0, 50)}" at ${Math.round(hit.rect.x + hit.rect.w / 2)},${Math.round(hit.rect.y + hit.rect.h / 2)}${extra}`, a.observe, 650)
    }
  )

  const focusApp = async (app?: string) => {
    const target = (app || ctx.lastApp || '').trim().toLowerCase()
    if (!target) return
    try {
      const fg = await h.win.call<{ process?: string; title?: string }>('foreground')
      const hit = (v?: string) => !!v && (v.toLowerCase().includes(target) || target.includes(v.toLowerCase()))
      if (hit(fg?.process) || hit(fg?.title)) return
      await h.win.call('focus', { title: target })
      await sleep(150)
    } catch {}
  }
  const foregroundNote = async () => {
    try {
      const fg = await h.win.call<{ process?: string; title?: string }>('foreground')
      return `Foreground: "${(fg.title || '').slice(0, 60)}" (${fg.process || '?'})`
    } catch {
      return ''
    }
  }
  const typeText = async (value: string) => {
    const lines = value.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) await h.win.call('keys', { keys: 'shift+enter' })
      if (lines[i]) await h.win.call('type', { text: lines[i] })
    }
  }

  s.registerTool(
    'keys',
    {
      description:
        'Press keys/chords: "ctrl+l", "alt+tab", "win+r", "enter", "ctrl+a delete" (space-separated sequence), media keys playpause/nexttrack/prevtrack/volumeup/volumedown/mute. Keys go to the focused window; pass `app` (or it uses the app you last worked in) so the right window is brought to the front first.',
      inputSchema: { keys: z.string(), app: z.string().optional(), observe: z.boolean().optional() }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('keys', a, true)
      if (lp) return lp
      const ep = c.begin()
      c.check(ep)
      const media = a.keys.split(/\s+/).every((k) => MEDIA.test(k))
      if (!media && !/\b(win|alt)\+/i.test(a.keys)) await focusApp(a.app)
      c.check(ep)
      try {
        await h.win.call('keys', { keys: a.keys })
      } catch (e: any) {
        return err(String(e?.message || e))
      }
      return ctx.result('pressed ' + a.keys + (media ? '' : '. ' + (await foregroundNote())), a.observe ?? false, 300)
    }
  )

  s.registerTool(
    'type',
    {
      description:
        'Type text with REAL keystrokes into any app — works where set_value/type_text fail (Telegram, Discord, browsers, games, custom-drawn UIs), any language/emoji. Optionally: app (window to bring to the front), into (visible label/placeholder of the field to click first, e.g. "Write a message..."), clear (select-all + delete first), submit (press Enter after). One call replaces click + paste + enter.',
      inputSchema: {
        text: z.string(),
        app: z.string().optional(),
        into: z.string().optional().describe('visible text of the input field to click before typing'),
        clear: z.boolean().optional(),
        submit: z.boolean().optional(),
        observe: z.boolean().optional()
      }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('type', a, true)
      if (lp) return lp
      const ep = c.begin()
      try {
        await focusApp(a.app)
        c.check(ep)
        if (a.into) {
          let scan = await c.scan({})
          let hits = c.find(a.into, scan, true).filter((x) => x.score >= 0.7)
          if (!hits.length) {
            await sleep(500)
            scan = await c.scan({})
            hits = c.find(a.into, scan, true).filter((x) => x.score >= 0.7)
          }
          if (!hits.length) return err(`Field "${a.into}" not found on screen — nothing typed. Use jarvis_screen to see the labels, or click the field first and call jarvis_type without \`into\`.`)
          const hit = hits[0]
          await c.clickAt(Math.round(hit.rect.x + hit.rect.w / 2), Math.round(hit.rect.y + hit.rect.h / 2), 'click')
          await sleep(220)
          c.check(ep)
        }
        if (a.clear) {
          await h.win.call('keys', { keys: 'ctrl+a' })
          await sleep(50)
          await h.win.call('keys', { keys: 'delete' })
          await sleep(50)
        }
        c.check(ep)
        await typeText(a.text)
        if (a.submit) {
          await sleep(120)
          await h.win.call('keys', { keys: 'enter' })
        }
      } catch (e: any) {
        return err(String(e?.message || e))
      }
      return ctx.result(`typed ${a.text.length} characters${a.submit ? ' and pressed Enter' : ''}. ${await foregroundNote()}`, a.observe ?? true, 500)
    }
  )

  // ---- low-level input -------------------------------------------------
  type Step = z.infer<typeof inputStepSchema>
  const clampMs = (v: number | undefined, d: number, max: number) => Math.max(0, Math.min(max, Math.round(v ?? d)))
  const pointOf = async (x: number | undefined, y: number | undefined, target: string | undefined, what: string) => {
    if (x !== undefined && y !== undefined) return { x: Math.round(x), y: Math.round(y) }
    if (!target) throw new Error(`${what}: give x,y or a visible-text target`)
    let scan = c.last && Date.now() - c.last.at < 700 ? c.last : await c.scan({})
    let hit = c.find(target, scan, true).filter((r) => r.score >= 0.7)[0]
    if (!hit) {
      await sleep(400)
      scan = await c.scan({})
      hit = c.find(target, scan, true).filter((r) => r.score >= 0.7)[0]
    }
    if (!hit) throw new Error(`${what}: "${target}" not found on screen`)
    return { x: Math.round(hit.rect.x + hit.rect.w / 2), y: Math.round(hit.rect.y + hit.rect.h / 2) }
  }
  const held = new Set<string>()
  const releaseAll = async () => {
    for (const k of [...held]) {
      const [keys, scan] = k.split('|')
      await h.win.call('keyup', { keys, scan: scan === '1' }).catch(() => {})
      held.delete(k)
    }
  }
  const holdFor = async (ms: number, ep: number) => {
    for (let left = ms; left > 0; left -= 200) {
      c.check(ep)
      await sleep(Math.min(200, left))
    }
  }
  const execStep = async (st: Step, ep: number): Promise<string> => {
    c.check(ep)
    const mods = (st.modifiers || '').replace(/\s+/g, '')
    const withMods = async <T>(fn: () => Promise<T>) => {
      if (mods) await h.win.call('keydown', { keys: mods })
      try {
        return await fn()
      } finally {
        if (mods) await h.win.call('keyup', { keys: mods }).catch(() => {})
      }
    }
    switch (st.do) {
      case 'wait': {
        const ms = clampMs(st.ms, 500, 15000)
        await holdFor(ms, ep)
        return `wait ${ms}ms`
      }
      case 'key': {
        if (!st.keys) throw new Error('key: keys missing')
        if (st.scan) {
          await h.win.call('keydown', { keys: st.keys, scan: true })
          await sleep(60)
          await h.win.call('keyup', { keys: st.keys, scan: true })
        } else await h.win.call('keys', { keys: st.keys })
        return `key ${st.keys}`
      }
      case 'hold': {
        if (!st.keys) throw new Error('hold: keys missing')
        const ms = clampMs(st.ms, 500, 20000)
        await holdKeyWithRepeat(h.win, st.keys, ms, !!st.scan, () => c.check(ep))
        return `hold ${st.keys} ${ms}ms`
      }
      case 'key_down':
      case 'key_up': {
        if (!st.keys) throw new Error(`${st.do}: keys missing`)
        const down = st.do === 'key_down'
        await h.win.call(down ? 'keydown' : 'keyup', { keys: st.keys, scan: !!st.scan })
        const tag = `${st.keys}|${st.scan ? 1 : 0}`
        if (down) held.add(tag)
        else held.delete(tag)
        return `${st.do} ${st.keys}`
      }
      case 'type':
        await typeText(st.text ?? '')
        return `type ${(st.text ?? '').length} chars`
      case 'move': {
        const p = await pointOf(st.x, st.y, st.target, 'move')
        await h.win.call('move', p)
        return `move ${p.x},${p.y}`
      }
      case 'click': {
        const p = await pointOf(st.x, st.y, st.target, 'click')
        await withMods(() => h.win.call('click', { ...p, button: st.button ?? 'left', double: (st.count ?? 1) >= 2 }))
        return `${st.button ?? 'left'}-click${(st.count ?? 1) >= 2 ? '×2' : ''} ${p.x},${p.y}${mods ? ' +' + mods : ''}`
      }
      case 'mouse_down':
      case 'mouse_up': {
        const p = st.x !== undefined || st.target ? await pointOf(st.x, st.y, st.target, st.do) : undefined
        await h.win.call('mousebtn', { ...(p ?? {}), button: st.button ?? 'left', state: st.do === 'mouse_down' ? 'down' : 'up' })
        return `${st.do} ${st.button ?? 'left'}`
      }
      case 'scroll': {
        const p = st.x !== undefined || st.target ? await pointOf(st.x, st.y, st.target, 'scroll') : undefined
        const n = Math.max(1, Math.min(60, Math.round(st.amount ?? 5)))
        const dir = st.direction ?? 'down'
        await withMods(() => h.win.call('scroll', { ...(p ?? {}), dy: dir === 'down' ? n : dir === 'up' ? -n : 0, dx: dir === 'right' ? n : dir === 'left' ? -n : 0 }))
        return `scroll ${dir} ${n}${p ? ` at ${p.x},${p.y}` : ''}`
      }
      case 'drag': {
        const a = await pointOf(st.x, st.y, st.target, 'drag from')
        const b = await pointOf(st.to_x, st.to_y, st.to_target, 'drag to')
        await withMods(() => h.win.call('drag', { x1: a.x, y1: a.y, x2: b.x, y2: b.y }))
        return `drag ${a.x},${a.y} → ${b.x},${b.y}`
      }
    }
  }
  const runSteps = async (steps: Step[], app: string | undefined, observe: boolean | undefined, ep: number) => {
    const budget = steps.reduce((t, st) => t + (st.do === 'wait' || st.do === 'hold' ? (st.ms ?? 500) : 0), 0)
    if (budget > 60000) return err('Sequence waits/holds add up to more than 60 s — split it into shorter sequences.')
    const log: string[] = []
    try {
      await focusApp(app)
      for (let i = 0; i < steps.length; i++) {
        try {
          log.push(await execStep(steps[i], ep))
        } catch (e: any) {
          if (/cancelled/.test(String(e?.message))) throw e
          return err(`Step ${i + 1} (${steps[i].do}) failed: ${e?.message || e}\nDone before that: ${log.join(' → ') || '(nothing)'}`)
        }
      }
    } catch (e: any) {
      return err(String(e?.message || e))
    } finally {
      await releaseAll()
    }
    return ctx.result(`ran ${steps.length} step(s): ${log.join(' → ')}. ${await foregroundNote()}`, observe ?? false, 350)
  }

  s.registerTool(
    'sequence',
    {
      description:
        'Run a timed series of low-level inputs in ONE call (games, drawing, drag & drop, multi-key combos, anything that needs timing). Steps run in order; e.g. press w for 500 ms, wait, Enter: [{do:"hold",keys:"w",ms:500},{do:"wait",ms:300},{do:"key",keys:"enter"}]. Step kinds: key (chord or "ctrl+a delete" list), hold (keep keys down for ms), key_down/key_up, type (text), wait (ms), click (x,y or target text; button left/right/middle; count 2 = double; modifiers "ctrl+shift"), move, mouse_down/mouse_up (button), scroll (direction, amount notches, optional x,y/target, modifiers), drag (x,y|target → to_x,to_y|to_target). Coordinates are screen pixels. Add scan:true on key steps for games that ignore normal key events. Max 60 steps, 60 s of waiting/holding in total; held keys are always released.',
      inputSchema: { steps: z.array(inputStepSchema).min(1).max(60), app: z.string().optional().describe('window to bring to the front first'), observe: z.boolean().optional() }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('sequence', a, true)
      if (lp) return lp
      return runSteps(a.steps, a.app, a.observe, c.begin())
    }
  )
  s.registerTool(
    'hold_key',
    {
      description: 'Hold a key (or chord) down for a number of milliseconds, then release — walking/steering in games, long-press. Example: keys "w", ms 800. scan:true for games that ignore normal key events.',
      inputSchema: { keys: z.string(), ms: z.number().describe('hold time in milliseconds (max 20000)'), app: z.string().optional(), scan: z.boolean().optional() }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('hold_key', a, true)
      if (lp) return lp
      return runSteps([{ do: 'hold', keys: a.keys, ms: a.ms, scan: a.scan }], a.app, false, c.begin())
    }
  )
  s.registerTool(
    'scroll_at',
    {
      description:
        'Scroll with the mouse wheel anywhere on screen (works in every app: browsers, Telegram, documents, maps, lists) — no element index needed. Scrolls whatever is under the pointer: pass x,y, or `target` (visible text to hover first), otherwise the current pointer position. amount = wheel notches (default 5, ~1/3 page each). modifiers "ctrl" zooms in browsers/maps.',
      inputSchema: {
        direction: z.enum(['up', 'down', 'left', 'right']),
        amount: z.number().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        target: z.string().optional(),
        modifiers: z.string().optional(),
        app: z.string().optional(),
        observe: z.boolean().optional()
      }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('scroll_at', a, true)
      if (lp) return lp
      return runSteps([{ do: 'scroll', direction: a.direction, amount: a.amount, x: a.x, y: a.y, target: a.target, modifiers: a.modifiers }], a.app, a.observe ?? true, c.begin())
    }
  )
  s.registerTool(
    'mouse',
    {
      description:
        'Raw mouse control at screen pixels or on a visible-text target: click / double / right / middle / move (hover) / down / up / drag. Use for canvases, games, sliders, drag & drop, ctrl/shift-click (modifiers "ctrl", "shift", "ctrl+shift"). Prefer jarvis_click_text for ordinary buttons.',
      inputSchema: {
        action: z.enum(['click', 'double', 'right', 'middle', 'move', 'down', 'up', 'drag']),
        x: z.number().optional(),
        y: z.number().optional(),
        target: z.string().optional().describe('visible text to point at instead of x,y'),
        to_x: z.number().optional(),
        to_y: z.number().optional(),
        to_target: z.string().optional(),
        button: z.enum(['left', 'right', 'middle']).optional().describe('for down/up'),
        modifiers: z.string().optional(),
        app: z.string().optional(),
        observe: z.boolean().optional()
      }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('mouse', a, true)
      if (lp) return lp
      const base = { x: a.x, y: a.y, target: a.target, modifiers: a.modifiers }
      const step: Step =
        a.action === 'click' ? { do: 'click', ...base }
        : a.action === 'double' ? { do: 'click', ...base, count: 2 }
        : a.action === 'right' ? { do: 'click', ...base, button: 'right' }
        : a.action === 'middle' ? { do: 'click', ...base, button: 'middle' }
        : a.action === 'move' ? { do: 'move', ...base }
        : a.action === 'down' ? { do: 'mouse_down', ...base, button: a.button }
        : a.action === 'up' ? { do: 'mouse_up', ...base, button: a.button }
        : { do: 'drag', ...base, to_x: a.to_x, to_y: a.to_y, to_target: a.to_target }
      return runSteps([step], a.app, a.observe ?? true, c.begin())
    }
  )

  // ---- native window computer use -------------------------------------
  const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n) + `\n… [${t.length - n} more characters cut — call get_app_state with max_nodes / look at a narrower window]` : t)
  const N = () => h.win
  const windowFor = async (a: { app?: string; window?: number }, ep: number): Promise<NWin> => {
    const want = (a.app || '').trim().toLowerCase()
    const pick = (ws: NWin[]) => {
      if (a.window) return ws.find((w) => w.id === a.window) ?? null
      const q = want || (ctx.lastWindow ? '' : ctx.lastApp.toLowerCase())
      if (!q && ctx.lastWindow) return ws.find((w) => w.id === ctx.lastWindow) ?? null
      if (!q) return null
      const proc = (w: NWin) => w.process.toLowerCase()
      return (
        ws.find((w) => proc(w) === q || w.app.toLowerCase() === q) ??
        ws.find((w) => w.title.toLowerCase() === q) ??
        ws.find((w) => proc(w).includes(q) || q.includes(proc(w))) ??
        ws.find((w) => w.title.toLowerCase().includes(q)) ??
        null
      )
    }
    for (let i = 0; i < 10; i++) {
      const w = pick(await N().call<NWin[]>('list_windows'))
      if (w) {
        ctx.lastWindow = w.id
        ctx.lastApp = a.app || w.process
        return w
      }
      if (a.window) break
      c.check(ep)
      await sleep(1000)
    }
    throw new Error(a.window ? `Window ${a.window} is closed. Call jarvis_list_apps for current windows.` : `No open window for "${a.app || ctx.lastApp}". Start it with jarvis_open_app (then jarvis_wait), or call jarvis_list_apps for exact names.`)
  }
  const stateText = (w: NWin, st: any, withHeader = true) => {
    const acc = st.accessibility || {}
    const tree: string = acc.tree || ''
    const lines = tree.split(/\r?\n/).filter(Boolean)
    const parts: string[] = []
    if (withHeader) {
      const shot = st.screenshot ? ` · screenshot ${st.screenshot.width}×${st.screenshot.height} (x,y and Frame values are in this screenshot)` : ''
      parts.push(`Window ${w.id} · "${w.title}" · ${w.process}${w.focused ? ' · focused' : ''}${shot}`)
    }
    if (acc.focused_element) parts.push(`Focused: ${acc.focused_element}`)
    if (acc.selected_text) parts.push(`Selected text: ${clip(acc.selected_text, 600)}`)
    parts.push(clip(tree, 16000) || '(no accessibility elements)')
    if (acc.truncated) parts.push('(tree truncated — pass max_nodes to see more)')
    if (acc.document_text) parts.push(`Document text:\n${clip(acc.document_text, 4000)}`)
    const named = lines.filter((l) => /^\s*\d+ \S+( \S+)? [^\s{(]/.test(l) && !/^\s*\d+ (pane|group|custom|window)\b/.test(l.trim().replace(/^\d+ /, ''))).length
    if (lines.length < 6 || named < 3)
      parts.push('NOTE: this window exposes almost no accessibility info (custom-drawn UI). Use the screenshot coordinates (click x,y), or jarvis_screen + jarvis_click_text("visible label") and jarvis_type(text, into:"field label").')
    return parts.join('\n')
  }
  const imageOf = (st: any) => {
    try {
      const p = st?.screenshot?.path
      if (!p) return null
      const data = readFileSync(p).toString('base64')
      rmSync(p, { force: true })
      return { type: 'image', data, mimeType: 'image/jpeg' }
    } catch {
      return null
    }
  }
  const winAction = async (name: string, a: any, cmd: string, args: Record<string, unknown>) => {
    const g = await ctx.consent()
    if (g) return g
    const lp = ctx.loop('win_' + name, a, true)
    if (lp) return lp
    const ep = c.begin()
    try {
      const w = await windowFor(a, ep)
      c.check(ep)
      const r = await N().call<any>(cmd, { window: w.id, ...args }, 45000)
      c.check(ep)
      const out = `${r?.done ?? 'done'}${r?.warning ? ` — WARNING: ${r.warning}` : ''}`
      const now: NWin | null = r?.window ?? null
      if (!now) return text(out + '\nThe window closed.')
      const st = await N().call<any>('get_window_state', { window: now.id, include_screenshot: false, max_nodes: 450 }, 30000)
      return text(`${out}\n\nUpdated state of window ${now.id} "${now.title}":\n${stateText(now, st, false)}`)
    } catch (e: any) {
      return err(String(e?.message || e))
    }
  }
  const target = {
    app: z.string().optional().describe('app/process name or window title, e.g. "Калькулятор", "vivaldi", "Telegram" (defaults to the last app you used)'),
    window: z.number().optional().describe('window id from jarvis_list_apps / get_app_state (more precise than app)')
  }
  const idx = z.union([z.number(), z.string()]).describe('element index from the latest get_app_state of this window')
  const parseElementIndex = (v: number | string | undefined): number | null => {
    if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? v : null
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim())
    return null
  }

  s.registerTool(
    'list_apps',
    { description: 'Running apps with their open windows (ids + titles), and installed apps you can start with jarvis_open_app.', inputSchema: { installed: z.boolean().optional().describe('also list installed apps (default true)') } },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      try {
        const r = await N().call<any>('list_apps', { installed: a.installed !== false }, 30000)
        const run = (r.running as any[]).map((x) => `- ${x.displayName}  (${x.id})\n${(x.windows as any[]).map((w) => `    window ${w.id} "${w.title}"${w.focused ? ' [focused]' : ''}${w.minimized ? ' [minimized]' : ''}`).join('\n')}`)
        const inst = (r.installed as any[]).map((x) => x.displayName)
        return text(`Running:\n${run.join('\n')}${inst.length ? `\n\nInstalled (start with jarvis_open_app): ${inst.join(', ')}` : ''}`)
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )
  s.registerTool(
    'get_app_state',
    {
      description:
        'PRIMARY way to look at an app: its window as an indexed accessibility tree (every control with element index, role, label, state, secondary actions and Frame in screenshot coordinates) plus a screenshot that works even when the window is covered. Call once per step before acting, and after big UI changes (actions already return the refreshed tree).',
      inputSchema: { ...target, max_nodes: z.number().optional().describe('default 450; raise for long pages/lists'), screenshot: z.boolean().optional().describe('default true') }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('screen', a, false)
      if (lp) return lp
      const ep = c.begin()
      try {
        const w = await windowFor(a, ep)
        const st = await N().call<any>('get_window_state', { window: w.id, include_screenshot: a.screenshot !== false, max_nodes: a.max_nodes ?? 450, max_dim: 1600 }, 30000)
        const img = imageOf(st)
        const content: any[] = [{ type: 'text', text: stateText((st.window as NWin) ?? w, st) }]
        if (img && h.isVision()) content.push(img)
        return { content }
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )
  s.registerTool(
    'click',
    {
      description: 'Click an element by element_index (preferred) or at x,y in the window screenshot. Activates the window first, waits for the UI to settle and returns the refreshed tree. click_count 2 = double-click; mouse_button right for context menus.',
      inputSchema: { ...target, element_index: idx.optional(), x: z.number().optional(), y: z.number().optional(), click_count: z.number().optional(), mouse_button: z.enum(['left', 'right', 'middle']).optional() }
    },
    async (a) => {
      if (a.element_index !== undefined) {
        const ei = parseElementIndex(a.element_index)
        if (ei === null) return err('Invalid element_index: expected a non-negative integer.')
        return winAction('click', a, 'click', { element_index: ei, click_count: a.click_count ?? 1, mouse_button: a.mouse_button ?? 'left' })
      }
      if (typeof a.x !== 'number' || !Number.isFinite(a.x) || typeof a.y !== 'number' || !Number.isFinite(a.y)) {
        return err('Provide either element_index or both finite x and y coordinates.')
      }
      return winAction('click', a, 'click', { x: a.x, y: a.y, click_count: a.click_count ?? 1, mouse_button: a.mouse_button ?? 'left' })
    }
  )
  s.registerTool(
    'perform_secondary_action',
    { description: 'Run a secondary action an element lists in get_app_state: Invoke, Toggle, Expand, Collapse, Select, ScrollIntoView, Scroll Up/Down, Raise.', inputSchema: { ...target, element_index: idx, action: z.string() } },
    async (a) => {
      const ei = parseElementIndex(a.element_index)
      if (ei === null) return err('Invalid element_index: expected a non-negative integer.')
      return winAction('secondary', a, 'perform_secondary_action', { element_index: ei, action: a.action })
    }
  )
  s.registerTool(
    'set_value',
    { description: 'Replace the value of an editable element (text field, combo box, slider) by element_index. Falls back to click + select-all + typing for custom fields.', inputSchema: { ...target, element_index: idx, value: z.string() } },
    async (a) => {
      const ei = parseElementIndex(a.element_index)
      if (ei === null) return err('Invalid element_index: expected a non-negative integer.')
      return winAction('set_value', a, 'set_value', { element_index: ei, value: a.value })
    }
  )
  s.registerTool(
    'type_text',
    { description: 'Type text into the focused control of the window (real Unicode keystrokes, any language/emoji). Click the field first if it is not focused. For multi-line/formatted content use jarvis_paste.', inputSchema: { ...target, text: z.string() } },
    async (a) => winAction('type', a, 'type_text', { text: a.text })
  )
  s.registerTool(
    'press_key',
    { description: 'Press a key or chord in the window: "Return", "Tab", "Escape", "ctrl+a", "Control_L+Shift_L+t", "alt+F4", "Up", "Page_Down", "F5". For media/volume keys use jarvis_keys.', inputSchema: { ...target, key: z.string() } },
    async (a) => winAction('key', a, 'press_key', { key: a.key })
  )
  s.registerTool(
    'scroll',
    { description: 'Scroll the window at x,y (screenshot coordinates; default the centre). scrollY > 0 scrolls down, < 0 up (pixels, ~100 per wheel notch); or give direction + pages.', inputSchema: { ...target, x: z.number().optional(), y: z.number().optional(), scrollY: z.number().optional(), scrollX: z.number().optional(), direction: z.enum(['up', 'down', 'left', 'right']).optional(), pages: z.number().optional() } },
    async (a) => {
      const amount = (a.pages ?? 1) * 600
      const sy = a.scrollY ?? (a.direction === 'down' ? amount : a.direction === 'up' ? -amount : 0)
      const sx = a.scrollX ?? (a.direction === 'right' ? amount : a.direction === 'left' ? -amount : 0)
      return winAction('scroll', a, 'scroll', { ...(a.x !== undefined ? { x: a.x, y: a.y } : {}), scrollY: sy || (sx ? 0 : 600), scrollX: sx })
    }
  )
  s.registerTool(
    'drag',
    { description: 'Drag from (from_x,from_y) to (to_x,to_y) in window screenshot coordinates (sliders, drag & drop, selecting).', inputSchema: { ...target, from_x: z.number(), from_y: z.number(), to_x: z.number(), to_y: z.number() } },
    async (a) => winAction('drag', a, 'drag', { from_x: a.from_x, from_y: a.from_y, to_x: a.to_x, to_y: a.to_y })
  )
  s.registerTool(
    'paste',
    { description: 'Paste text into the focused field of the window via the clipboard (restored afterwards) — best for long, multi-line or formatted content. format "html" pastes rich text (headings, lists, bold) into editors.', inputSchema: { ...target, text: z.string(), format: z.enum(['text', 'html']).optional() } },
    async (a) => winAction('paste', a, 'paste', { text: a.text, format: a.format ?? 'text' })
  )

  // ---- system controls & navigation -----------------------------------
  s.registerTool(
    'volume',
    {
      description:
        'System volume. action: get | set (level 0-100) | up | down (step, default 10) | mute | unmute | apps (list apps playing sound with their own volume). Pass app ("Spotify", "Яндекс Музыка", "chrome") to change only that app.',
      inputSchema: { action: z.enum(['get', 'set', 'up', 'down', 'mute', 'unmute', 'apps']), level: z.number().optional(), step: z.number().optional(), app: z.string().optional() }
    },
    async (a) => {
      try {
        const r = await h.win.call<any>('volume', a)
        if (Array.isArray(r)) return text(r.length ? r.map((x) => `${x.app}: ${x.level}%${x.muted ? ' (muted)' : ''}`).join('\n') : 'no app is playing sound')
        return text(`volume ${r.level}%${r.muted ? ' (muted)' : ''}`)
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )
  s.registerTool(
    'media',
    { description: 'Media keys for whatever is playing (Spotify, YouTube, Яндекс Музыка…): play_pause, next, previous, stop.', inputSchema: { action: z.enum(['play_pause', 'next', 'previous', 'stop']) } },
    async (a) => {
      const k = { play_pause: 'playpause', next: 'nexttrack', previous: 'prevtrack', stop: 'stop' }[a.action]
      await h.win.call('keys', { keys: k })
      return text(`sent ${a.action}`)
    }
  )
  s.registerTool(
    'window_control',
    {
      description: 'Arrange a window: minimize | maximize | restore | close | focus | move (x,y) | resize (width,height) | center | snap_left | snap_right | snap_top | snap_bottom | topmost_on | topmost_off | next_monitor.',
      inputSchema: {
        ...target,
        action: z.enum(['minimize', 'maximize', 'restore', 'close', 'focus', 'move', 'resize', 'center', 'snap_left', 'snap_right', 'snap_top', 'snap_bottom', 'topmost_on', 'topmost_off', 'next_monitor']),
        x: z.number().optional(),
        y: z.number().optional(),
        width: z.number().optional(),
        height: z.number().optional()
      }
    },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('window_control', a, true)
      if (lp) return lp
      const ep = c.begin()
      try {
        const w = await windowFor(a, ep)
        const r = await h.win.call<any>('window_control', { window: w.id, action: a.action, x: a.x, y: a.y, width: a.width, height: a.height })
        return text(r?.closed ? `closed "${w.title}"` : `${a.action}: "${r.title}" now at ${r.x},${r.y} ${r.w}×${r.h}${r.minimized ? ' (minimized)' : ''}`)
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )
  s.registerTool(
    'desktop',
    { description: 'Desktop and screen: show_desktop (minimise all windows) | restore_all | lock (lock the PC) | screen_off | brightness (level 0-100, laptops).', inputSchema: { action: z.enum(['show_desktop', 'restore_all', 'lock', 'screen_off', 'brightness']), level: z.number().optional() } },
    async (a) => {
      if (a.action !== 'brightness') {
        const g = await ctx.consent()
        if (g) return g
      }
      try {
        const r = await h.win.call<any>('desktop', a, 20000)
        return text(typeof r === 'string' ? r : `brightness ${r}%`)
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )
  s.registerTool(
    'wait',
    {
      description: 'Pause so slow things can finish instead of retrying tools: an app opening, a web page loading, a dialog appearing. Either wait a fixed number of seconds, or until:"stable" (default) — returns as soon as the screen has stopped changing (or at the timeout).',
      inputSchema: {
        seconds: z.number().optional().describe('fixed pause, 0.5–60 s (ignored when until is "stable")'),
        until: z.enum(['stable', 'time']).optional().describe('"stable" = until the screen stops changing (default), "time" = exactly `seconds`'),
        timeout: z.number().optional().describe('max seconds to wait for stability (default 15)')
      }
    },
    async (a) => {
      const lp = ctx.loop('wait', a, false)
      if (lp) return lp
      const ep = c.begin()
      try {
        if (a.until === 'time' || (a.seconds !== undefined && a.until === undefined && a.timeout === undefined)) {
          const ms = Math.min(60, Math.max(0.5, a.seconds ?? 2)) * 1000
          const t0 = Date.now()
          while (Date.now() - t0 < ms) {
            c.check(ep)
            await sleep(Math.min(300, ms - (Date.now() - t0)))
          }
          return text(`waited ${(ms / 1000).toFixed(1)} s`)
        }
        const g = await ctx.consent()
        if (g) return g
        const r = await c.waitStable({ timeoutSec: a.timeout ?? 15, epoch: ep })
        return text(
          r.stable
            ? `Screen settled after ${(r.waitedMs / 1000).toFixed(1)} s. Active window: "${r.title}". Continue.`
            : `Still changing after ${(r.waitedMs / 1000).toFixed(0)} s (probably an animation, video or a page still loading). Active window: "${r.title}". Continue anyway, or wait again / use jarvis_wait_for with expected text.`
        )
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )
  s.registerTool(
    'wait_for',
    { description: 'Wait (polling) until some text appears on screen (or disappears with gone:true), or until a window whose title/process contains `window` exists. Default timeout 12 s.', inputSchema: { text: z.string().optional(), window: z.string().optional(), gone: z.boolean().optional(), timeout: z.number().optional() } },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      if (!a.text && !a.window) return err('give text or window')
      const r = await c.waitFor({ text: a.text, window: a.window, gone: a.gone, timeoutSec: a.timeout, epoch: c.begin() })
      return r.ok ? text(r.detail) : err(r.detail)
    }
  )
  s.registerTool(
    'open_app',
    { description: 'Launch an application by NAME (searches the Start menu: "Yandex Music", "Spotify", "Notepad", "Chrome", "Calculator"…) or open a file/URL, wait for its window, focus it, and report what is on screen. If the app is already running it is focused instead.', inputSchema: { name: z.string(), wait: z.number().optional().describe('ms to wait for the window (default 7000)') } },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('open_app', a, true)
      if (lp) return lp
      try {
        const existing = (await h.win.call<WinWindow[]>('windows')).find((w) => w.process.toLowerCase().includes(a.name.toLowerCase()) || w.title.toLowerCase().includes(a.name.toLowerCase()))
        if (existing && !/\.(exe|lnk)$|^https?:/i.test(a.name)) {
          await h.win.call('focus', { hwnd: existing.hwnd })
          return ctx.result(`focused already-open "${existing.title}" (${existing.process})`, true, 500)
        }
      } catch {}
      try {
        const r = await h.win.call<{ how: string; window: WinWindow | null }>('launch', { name: a.name, wait: a.wait ?? 7000 }, (a.wait ?? 7000) + 15000)
        return ctx.result(`launched (${r.how})${r.window ? ` → window "${r.window.title}" (${r.window.process})` : ' — no new window detected yet'}`, true, 700)
      } catch (e: any) {
        return err(String(e?.message || e))
      }
    }
  )
  s.registerTool(
    'open_url',
    { description: 'Open a URL in the default browser (reuses the running browser: opens a new tab). Waits briefly and reports the active window.', inputSchema: { url: z.string() } },
    async ({ url }) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('open_url', { url }, true)
      if (lp) return lp
      const targetUrl = /^[a-z][a-z0-9+.-]*:/i.test(url.trim()) ? url.trim() : 'https://' + url.trim()
      if (!/^https?:\/\//i.test(targetUrl)) return err('Only http:// and https:// URLs are allowed.')
      await h.win.call('launch', { name: targetUrl, wait: 1200 }, 15000)
      return ctx.result(`opened ${targetUrl}`, true, 1600)
    }
  )
  s.registerTool(
    'focus_window',
    { description: 'Bring a window to the foreground by title substring, process name, or hwnd; verifies and reports the active window.', inputSchema: { title: z.string().optional(), hwnd: z.number().optional() } },
    async (a) => {
      const g = await ctx.consent()
      if (g) return g
      const lp = ctx.loop('focus_window', a, true)
      if (lp) return lp
      try {
        await h.win.call('focus', a)
      } catch (e: any) {
        return err(String(e?.message || e) + '. Use jarvis_windows to see what is open.')
      }
      return ctx.result('focused window', true, 500)
    }
  )
}
