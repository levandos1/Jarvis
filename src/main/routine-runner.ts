import { shell } from 'electron'
import type { Routine, RoutineStep } from '../shared/types'
import type { WinBridge } from './win'
import type { Computer } from './computer'

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms))

/** Hold a key down with realistic auto-repeat (~400 ms initial delay, 35 ms repeat), always releasing on exit. */
export async function holdKeyWithRepeat(
  win: WinBridge,
  keys: string,
  ms: number,
  scan: boolean,
  checkCancel?: () => void
) {
  const clamped = Math.max(0, Math.min(20000, ms))
  await win.call('keydown', { keys, scan })
  try {
    const t0 = Date.now()
    const first = Math.min(400, clamped)
    for (let left = first; left > 0; left -= 200) {
      checkCancel?.()
      await sleep(Math.min(200, left))
    }
    while (Date.now() - t0 < clamped) {
      checkCancel?.()
      await win.call('keydown', { keys, scan })
      await sleep(35)
    }
  } finally {
    await win.call('keyup', { keys, scan }).catch(() => {})
  }
}

export interface RoutineRunnerDeps {
  win: WinBridge
  computer: Computer
  say(text: string): Promise<void>
  powershell(cmd: string): Promise<string>
  runAgentTask(prompt: string): Promise<void>
}

export async function runRoutine(r: Routine, deps: RoutineRunnerDeps): Promise<string> {
  const log: string[] = []
  for (const step of r.steps) {
    try {
      const res = await runStepInner(step, deps)
      if (step.after) await sleep(Math.min(step.after, 60000))
      log.push(res)
    } catch (e: any) {
      log.push(`step ${step.type} failed: ${e?.message || e}`)
    }
  }
  return log.join('\n')
}

async function openTarget(target: string, deps: RoutineRunnerDeps) {
  if (/^https?:\/\//i.test(target)) {
    await shell.openExternal(target)
    return
  }
  try {
    await deps.win.call('launch', { name: target, wait: 3000 }, 15000)
    return
  } catch {
    const err = await shell.openPath(target)
    if (err) throw new Error(err)
  }
}

async function runStepInner(step: RoutineStep, deps: RoutineRunnerDeps): Promise<string> {
  switch (step.type) {
    case 'focus':
      await deps.win.call('focus', { title: step.target })
      return 'focused ' + step.target
    case 'click': {
      let x = step.x ?? 0
      let y = step.y ?? 0
      if (step.text) {
        const c = deps.computer
        let hit = c.find(step.text, await c.scan({}), true).filter((m) => m.score >= 0.7)[0]
        if (!hit) {
          await sleep(600)
          hit = c.find(step.text, await c.scan({}), true).filter((m) => m.score >= 0.7)[0]
        }
        if (!hit) throw new Error(`"${step.text}" is not on screen`)
        x = Math.round(hit.rect.x + hit.rect.w / 2)
        y = Math.round(hit.rect.y + hit.rect.h / 2)
      }
      await deps.win.call('click', { x, y, button: step.button ?? 'left', count: step.count ?? 1 })
      return `clicked ${x},${y}`
    }
    case 'move':
      await deps.win.call('move', { x: step.x, y: step.y })
      return 'moved'
    case 'scroll': {
      const n = Math.max(1, Math.min(60, step.amount))
      await deps.win.call('scroll', {
        ...(step.x !== undefined ? { x: step.x, y: step.y } : {}),
        dy: step.direction === 'down' ? n : step.direction === 'up' ? -n : 0,
        dx: step.direction === 'right' ? n : step.direction === 'left' ? -n : 0
      })
      return 'scrolled'
    }
    case 'hold':
      await holdKeyWithRepeat(deps.win, step.keys, step.ms, !!step.scan)
      return 'held ' + step.keys
    case 'say':
      await deps.say(step.text)
      return 'said'
    case 'open':
      await openTarget(step.target, deps)
      return 'opened ' + step.target
    case 'run':
      return (await deps.powershell(step.command)).slice(0, 400) || 'ran'
    case 'keys':
      await deps.win.call('keys', { keys: step.keys, scan: !!step.scan })
      return 'keys'
    case 'type':
      await deps.win.call('type', { text: step.text, char_delay: step.charDelay ?? 4 })
      return 'typed'
    case 'wait':
      await sleep(Math.min(step.ms, 60000))
      return 'waited'
    case 'agent':
      await deps.runAgentTask(step.prompt)
      return 'agent task done'
  }
}
