import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { targetSchema, text, err, type ToolContext } from './shared'

export function registerVoiceTools(s: McpServer, ctx: ToolContext) {
  const { hub: h } = ctx

  s.registerTool(
    'say',
    {
      description:
        'Speak aloud (the only way to talk). Returns immediately; speech splits into sentences and streams smoothly in the background. Keep normal replies to 1–2 short sentences; when asked for a story, poem, detailed explanation, or reading text aloud, pass the FULL text in ONE single say call (never split a story into multiple say calls). Never read code, file paths, or URLs. For Russian speech, write all numbers, negative numbers, decimals, percentages, dates, and times in Russian words inflected for the grammatical case and gender of the sentence (e.g. «минус двести тридцать два», «тридцать один», «сорок три тысячи четыреста тридцать четыре»), never digits.',
      inputSchema: {
        text: z.string().describe("what to say in the user's language (short for routine replies, or the complete text in one call for stories/explanations; for Russian, write all numbers, negative numbers, percentages, dates, and times in inflected Russian words, never digits)"),
        highlight: z.array(targetSchema).optional(),
        wait: z.boolean().optional().describe('block until the line has been spoken (default false: keep working while speaking)'),
        expect_reply: z.enum(['yes', 'maybe', 'no']).optional().describe('whether a spoken follow-up is expected: "yes" (question/offer/active chat), "maybe" (informative reply/story), "no" (completed command/thanks/goodbye)')
      }
    },
    async ({ text: t, highlight, wait, expect_reply }) => {
      const targets = highlight?.length ? await ctx.resolveTargets(highlight) : []
      const speaking = h.say(t, targets, { expectReply: expect_reply })
      if (wait) await Promise.race([speaking, new Promise((r) => setTimeout(r, 45000))])
      return text(wait ? 'spoken' : 'queued')
    }
  )

  s.registerTool(
    'ask',
    {
      description: 'Ask the user a question out loud and wait for their spoken (or tapped) answer. Optionally offer choices. Returns the reply.',
      inputSchema: { question: z.string(), options: z.array(z.string()).optional(), highlight: z.array(targetSchema).optional() }
    },
    async ({ question, options, highlight }) => {
      if (highlight?.length) h.highlight(await ctx.resolveTargets(highlight), 60000)
      const a = await h.ask(question, options)
      h.clearHighlight()
      return text(a ? `User answered: ${a}` : 'The user did not answer in time.')
    }
  )

  s.registerTool(
    'highlight',
    {
      description: 'Outline/point at parts of the screen without speaking (stays ~8 s or until jarvis_clear_highlight). Use find (visible text), mark (item number) or x/y/w/h.',
      inputSchema: { targets: z.array(targetSchema), seconds: z.number().optional() }
    },
    async ({ targets, seconds }) => {
      const g = await ctx.consent()
      if (g) return g
      const resolved = await ctx.resolveTargets(targets)
      if (!resolved.length) return err('Nothing to highlight — targets could not be located. Use find:"exact visible text" (item numbers only work for numbers printed by jarvis_screen in this task).')
      h.highlight(resolved, (seconds ?? 8) * 1000)
      return text(`highlighted ${resolved.length} target(s): ${resolved.map((r) => `${r.label ?? ''} @${Math.round(r.x + r.w / 2)},${Math.round(r.y + r.h / 2)}`.trim()).join('; ')}`)
    }
  )

  s.registerTool('clear_highlight', { description: 'Remove screen highlights.', inputSchema: {} }, async () => {
    h.clearHighlight()
    return text('cleared')
  })

  s.registerTool(
    'voice_engine',
    {
      description: 'Reload or unload the local F5-TTS voice model (e.g. unload to free GPU VRAM for a game/app, or reload when the user wants voice back).',
      inputSchema: { action: z.enum(['reload', 'unload']) }
    },
    async ({ action }) => {
      if (!h.controlVoiceEngine) return err('Voice engine control is unavailable.')
      return text(await h.controlVoiceEngine(action))
    }
  )
}
