import { z } from 'zod'
import type { HighlightTarget } from '../../shared/types'
import type { Computer } from '../computer'
import type { Hub } from './index'

export const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] })
export const err = (t: string) => ({ content: [{ type: 'text' as const, text: t }], isError: true })

export const targetSchema = z.object({
  x: z.number().optional().describe('screen x (pixels)'),
  y: z.number().optional(),
  w: z.number().optional(),
  h: z.number().optional(),
  find: z.string().optional().describe('visible on-screen text to find (OCR / accessibility) and outline'),
  mark: z.number().optional().describe('item number [N] printed by jarvis_screen / jarvis_click_text ONLY — never an element_index from get_app_state (use find for those)'),
  label: z.string().optional().describe('short caption drawn next to the outline'),
  shape: z.enum(['box', 'circle', 'arrow', 'underline']).optional()
})

export interface ToolContext {
  hub: Hub
  computer: Computer
  lastApp: string
  lastWindow: number
  resolveTargets(targets: z.infer<typeof targetSchema>[]): Promise<HighlightTarget[]>
  consent(): Promise<ReturnType<typeof err> | null>
  loop(tool: string, args: unknown, isAction: boolean): ReturnType<typeof err> | null
  result(summary: string, observe: boolean | undefined, settle?: number): Promise<ReturnType<typeof text>>
}
