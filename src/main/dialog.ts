// Pure voice dialog policies: ack suppression/barge-in, follow-up window, and response echo filtering.
import { normalize, phraseScore } from '../shared/textmatch'
import type { Settings } from '../shared/types'

export const SPEECH_ECHO_WINDOW_MS = 5000
export const SPEECH_ECHO_EXACT_WINDOW_MS = 2500
export const SPEECH_ECHO_MIN_WORDS = 2
export const SPEECH_ECHO_MIN_EXACT_CHARS = 8
export const SPEECH_ECHO_OVERLAP = 0.75
export const SPEECH_ECHO_MAX_BUFFER = 500
export const AUTO_FOLLOWUP_SCALE = 0.8

export function autoFollowupSeconds(followupSeconds: number): number {
  return followupSeconds > 0 ? Number((followupSeconds * AUTO_FOLLOWUP_SCALE).toFixed(2)) : 0
}

export interface AckEligibility {
  wakeAck: Settings['wakeAck']
  voiceEnabled: boolean
  speakingDepth: number
  userSpeaking: boolean
  hasPendingJobs: boolean
}

export function canStartAck(ctx: AckEligibility): boolean {
  return (
    ctx.wakeAck !== 'off' &&
    ctx.voiceEnabled &&
    ctx.speakingDepth === 0 &&
    !ctx.userSpeaking &&
    !ctx.hasPendingJobs
  )
}

/** Coordinates ack() synthesis and playback so user speech cancels ack cleanly without losing command mode. */
export class AckGuard {
  private epoch = 0
  private playing = false
  private playId = ''

  get isPlaying(): boolean {
    return this.playing
  }

  begin(ctx: AckEligibility): number | null {
    return canStartAck(ctx) ? this.epoch : null
  }

  startPlayback(epoch: number, playId: string, ctx: AckEligibility): boolean {
    if (epoch !== this.epoch || !canStartAck(ctx)) return false
    this.playing = true
    this.playId = playId
    return true
  }

  interrupt(): string | null {
    this.epoch++
    if (!this.playing) return null
    this.playing = false
    const activeId = this.playId
    this.playId = ''
    return activeId || null
  }

  finish(playId: string, epoch: number): { completedNaturally: boolean } {
    if (this.playId === playId) {
      this.playId = ''
      this.playing = false
    }
    return { completedNaturally: epoch === this.epoch }
  }
}

export interface FollowupContext {
  lastWasVoice: boolean
  followupSuppressed: boolean
  runningRoutine: boolean
  agentBusy: boolean
  turnErrored: boolean
  hasPendingAsk: boolean
  pendingConfirms: number
  hasControlPrompt: boolean
  followupSeconds: number
}

export type PostSpeechAction = 'ask-listening' | 'thinking' | 'followup' | 'idle'

export function shouldOpenFollowup(ctx: FollowupContext): boolean {
  return (
    ctx.lastWasVoice &&
    !ctx.followupSuppressed &&
    !ctx.runningRoutine &&
    !ctx.agentBusy &&
    !ctx.turnErrored &&
    !ctx.hasPendingAsk &&
    ctx.pendingConfirms === 0 &&
    !ctx.hasControlPrompt &&
    ctx.followupSeconds > 0
  )
}

export function resolvePostSpeechAction(ctx: FollowupContext & { interrupted: boolean }): PostSpeechAction {
  if (ctx.hasPendingAsk) return 'ask-listening'
  if (ctx.agentBusy) return 'thinking'
  if (!ctx.interrupted && shouldOpenFollowup(ctx)) return 'followup'
  return 'idle'
}

export function shouldPlaySleepEarcon(timedOut: boolean, silentFollowup: boolean): boolean {
  return timedOut && !silentFollowup
}

export function appendSpokenHistory(prev: string, chunk: string): string {
  const next = [prev, chunk.trim()].filter(Boolean).join(' ')
  return next.length > SPEECH_ECHO_MAX_BUFFER ? next.slice(-SPEECH_ECHO_MAX_BUFFER) : next
}

export const SPEECH_ECHO_RECENT_TAIL = 220

export function isSpeechEcho(text: string, lastSpokenText: string, elapsedMs: number): boolean {
  if (!lastSpokenText || elapsedMs < 0 || elapsedMs > SPEECH_ECHO_WINDOW_MS) return false
  const normText = normalize(text)
  const recentTail = lastSpokenText.length > SPEECH_ECHO_RECENT_TAIL ? lastSpokenText.slice(-SPEECH_ECHO_RECENT_TAIL) : lastSpokenText
  const normSpoken = normalize(recentTail)
  if (!normText || !normSpoken) return false
  const words = normText.split(' ').filter(Boolean)
  if (words.length < SPEECH_ECHO_MIN_WORDS) {
    // Never discard short single-word user replies such as «да», «нет», «спасибо», «дальше».
    return (
      normText === normSpoken &&
      elapsedMs <= SPEECH_ECHO_EXACT_WINDOW_MS &&
      normText.length >= SPEECH_ECHO_MIN_EXACT_CHARS
    )
  }
  const spokenWords = normSpoken.split(' ').filter(Boolean)
  if (words.length > spokenWords.length) return false
  const wordMatches = (a: string, b: string) => a === b || (a.length > 3 && b.length > 3 && phraseScore(a, b) >= 0.8)
  const maxSpan = words.length + 1
  for (let start = 0; start < spokenWords.length; start++) {
    if (!wordMatches(words[0], spokenWords[start])) continue
    const end = Math.min(spokenWords.length, start + maxSpan)
    let hits = 0
    let cursor = start
    for (const w of words) {
      for (let j = cursor; j < end; j++) {
        if (wordMatches(w, spokenWords[j])) {
          hits++
          cursor = j + 1
          break
        }
      }
    }
    if (hits / words.length >= SPEECH_ECHO_OVERLAP) return true
  }
  return false
}

export function isStopCommand(text: string): boolean {
  const quick = text.toLowerCase().replace(/[^\p{L}\s]/gu, '').trim()
  return /^(стоп|отмена|отмени|хватит|замолчи|stop|cancel|abort|enough|never ?mind)$/.test(quick)
}
