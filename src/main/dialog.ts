// Pure voice dialog policies: ack suppression/barge-in, follow-up window, and response echo filtering.
import { normalize, phraseScore } from '../shared/textmatch'
import type { ExpectReply, Settings } from '../shared/types'

export type { ExpectReply }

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

export function followupSecondsFor(expectReply: ExpectReply, baseSeconds: number): number {
  if (baseSeconds <= 0 || expectReply === 'no') return 0
  if (expectReply === 'yes') return Number(Math.max(baseSeconds, 7).toFixed(2))
  return Number(Math.min(4.5, Math.max(3, baseSeconds * 0.55)).toFixed(2))
}

const QUESTION_OFFER_RE = /(?:^|[\s,;(])(могу попробовать|попробовать|хотите|сделать ещё|продолжить|подсказать|нужно ещё|чем ещё помочь|чем могу помочь|shall i|would you like|want me to|anything else|how can i help)(?=$|[\s,.;!?…])/iu
const CLOSURE_RE = /(?:^|\s)(пожалуйста|всегда к вашим услугам|рад помочь|не за что|спокойной ночи|доброй ночи|до встречи|до свидания|готово|выполнено|сделано|принято|запущен[аоы]?|открыт[аоы]?|открыл|закрыт[аоы]?|закрыл|выключен[аоы]?|включён[аоы]?|включен[аоы]?|громкость|звук выключен|звук включён|на паузе|рабочий стол|youre welcome|my pleasure|anytime|goodnight|good night|goodbye|done|launched|opened|closed|muted|unmuted|volume at|desktop)(?=$|\s)/iu
const ASSISTANT_DISMISSAL_RE = /(?:^|\s)(как скажете|как пожелаете|если захотите вернуться|если понадоблюсь|я рядом|обращайтесь|просто позовите|зовите если|всегда к вашим услугам|рад помочь|не за что|до встречи|до свидания|доброй ночи|спокойной ночи|let me know if you need|im right here|i am here if you need|as you wish|very good sir|always at your service|my pleasure|good night|goodbye)(?=$|\s)/iu

export function collapseRepeats(norm: string): string {
  const words = norm.split(' ').filter(Boolean)
  const out: string[] = []
  for (const w of words) {
    if (out[out.length - 1] !== w) out.push(w)
  }
  return out.join(' ')
}

export function inferExpectReply(text: string, explicit?: ExpectReply, isFastCommand?: boolean): ExpectReply {
  if (explicit === 'no' || isFastCommand) return 'no'
  const trimmed = text.trim()
  if (!trimmed) return explicit ?? 'maybe'
  if (explicit === 'yes' || /[?？]\s*$/.test(trimmed)) return 'yes'
  const tail = trimmed.split(/(?<=[.!?…])\s+/).pop() || trimmed
  const norm = normalize(trimmed)
  if (norm && !QUESTION_OFFER_RE.test(tail) && ASSISTANT_DISMISSAL_RE.test(norm)) return 'no'
  if (explicit === 'maybe') return 'maybe'
  if (QUESTION_OFFER_RE.test(tail)) return 'yes'
  if (!norm) return 'maybe'
  if (norm.split(' ').length <= 10 && CLOSURE_RE.test(norm)) return 'no'
  return 'maybe'
}

const BACKCHANNEL_SET = new Set([
  'угу', 'ага', 'мм', 'ммм', 'мгм', 'да', 'да да', 'понятно', 'ясно', 'окей', 'ок', 'хорошо', 'ладно', 'круто', 'класс',
  'uh huh', 'uhhuh', 'mhm', 'mm hmm', 'yeah', 'yep', 'right', 'okay', 'ok', 'got it', 'i see', 'sure'
])

const PAUSE_RE = /^(подожди|подождите|постой|секунду|секундочку|минутку|минуточку|пауза|на паузу|притормози|стой|погоди|wait|wait a second|wait a sec|hold on|pause|one second|one moment|hang on|just a second)$/
const PAUSE_LEAD_RE = /^(?:(?:сейчас|вообще|ну|ладно|эй|слушай|стоп|так|подожди|погоди|стой)\s+){0,3}(подожди|подождите|погоди|постой|секунду|секундочку|минутку|минуточку|пауза|притормози|стой)$/
const RESUME_RE = /^(?:(?:ладно|ну|хорошо|окей|ок|давай|ага|всё|понятно|ясно|alright|ok|okay|well|fine)\s+)?(продолжай|продолжи|продолжайте|давай дальше|дальше|читай дальше|говори дальше|договаривай|сними с паузы|continue|go on|keep going|resume|carry on)$/
const THANKS_RE = /^(спасибо|спасибо большое|спасибо огромное|спасибо джарвис|благодарю|мерси|от души|thanks|thank you|thanks a lot|thank you very much|thank you jarvis)$/
const FAREWELL_RE = /^(пока|до свидания|до встречи|спокойной ночи|доброй ночи|отбой|bye|goodbye|goodnight|good night|see you|see ya)$/
const HARD_CLOSE_RE = /^(да нет|да не|нет|не|не ничего|нет ничего|ничего|да ничего|ничего не надо|ничего не нужно|не надо|не нужно|нет спасибо|спасибо нет|спасибо не надо|больше ничего|всё спасибо|спасибо всё|на этом всё|пока всё|всё достаточно|всё хватит|ладно всё|ладно пока|окей спасибо|хорошо спасибо|да всё|нет всё|всё не надо|no|nope|nah|no thanks|nothing|nothing else|no nothing|thats all|that is all|all done|im good|no need)$/
const SOFT_CLOSE_RE = /^(понял|понятно|ясно|окей|ок|хорошо|ладно|отлично|супер|круто|класс|угу|ага|всё|достаточно|принято|готово|got it|understood|okay|ok|alright|cool|great|all good|sounds good|fine|nice)$/

export function isBackchannel(text: string): boolean {
  const n = normalize(text)
  return Boolean(n) && BACKCHANNEL_SET.has(n)
}

export function isPauseCommand(text: string): boolean {
  const c = collapseRepeats(normalize(text))
  if (!c) return false
  if (PAUSE_RE.test(c)) return true
  const words = c.split(' ')
  return words.length <= 4 && PAUSE_LEAD_RE.test(c)
}

export function isResumeCommand(text: string): boolean {
  const c = collapseRepeats(normalize(text))
  return Boolean(c) && RESUME_RE.test(c)
}

export function isBargeControlPhrase(text: string): boolean {
  const n = normalize(text)
  if (!n) return false
  if (isStopCommand(n) || isPauseCommand(n)) return true
  const words = n.split(' ').filter(Boolean)
  if (words.length <= 2 && /^(пауз|подожд|погод|секунд|минуточ|притормоз|стоп|хватит|замолч|отмен|уэйт|вэйт|тише|wait|pause|stop|hold|cancel|quiet)/.test(words[0])) {
    return true
  }
  return false
}

export function countMeaningfulBargeWords(text: string): number {
  const n = normalize(text)
  if (!n || isBackchannel(n)) return 0
  return n.split(' ').filter((w) => w.length >= 2).length
}

export type FollowupIntent = 'resume' | 'stop' | 'thanks' | 'farewell' | 'silent-close' | 'command'

export function classifyFollowupUtterance(
  text: string,
  expectReply: ExpectReply,
  hasPausedSpeech: boolean
): FollowupIntent {
  const c = collapseRepeats(normalize(text))
  if (!c) return 'silent-close'
  if (hasPausedSpeech && isResumeCommand(c)) return 'resume'
  if (isStopCommand(c)) return 'stop'
  if (THANKS_RE.test(c)) return 'thanks'
  if (FAREWELL_RE.test(c)) return 'farewell'
  if (HARD_CLOSE_RE.test(c)) return 'silent-close'
  if (expectReply !== 'yes' && SOFT_CLOSE_RE.test(c)) return 'silent-close'
  return 'command'
}

export function isIgnoreReply(text: string): boolean {
  return /^\[?\s*IGNORE\s*\]?$/i.test(text.trim())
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
  expectReply?: ExpectReply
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
    ctx.followupSeconds > 0 &&
    ctx.expectReply !== 'no'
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
  const wordMatches = (a: string, b: string, isLast: boolean) =>
    a === b || (a.length > 3 && b.length > 3 && phraseScore(a, b) >= 0.8) || (isLast && a.length >= 2 && b.startsWith(a))
  const maxSpan = words.length + 1
  const matchFrom = (start: number, wordOffset: number): boolean => {
    const end = Math.min(spokenWords.length, start + maxSpan)
    let hits = 0
    let cursor = start
    for (let wi = wordOffset; wi < words.length; wi++) {
      const w = words[wi]
      const isLast = wi === words.length - 1
      for (let j = cursor; j < end; j++) {
        if (wordMatches(w, spokenWords[j], isLast)) {
          hits++
          cursor = j + 1
          break
        }
      }
    }
    return hits / words.length >= SPEECH_ECHO_OVERLAP
  }
  for (let start = 0; start < spokenWords.length; start++) {
    if (wordMatches(words[0], spokenWords[start], words.length === 1) && matchFrom(start, 0)) return true
    if (words.length >= 4 && wordMatches(words[1], spokenWords[start], false) && matchFrom(start, 1)) return true
  }
  return false
}

export function isQuestionEcho(text: string, question: string, elapsedMs: number): boolean {
  if (!question || elapsedMs < 0 || elapsedMs > SPEECH_ECHO_WINDOW_MS) return false
  const qt = new Set(normalize(question).split(' ').filter(Boolean))
  const tt = normalize(text).split(' ').filter(Boolean)
  if (!tt.length) return true
  // Never swallow short single-word answers such as «PDF», «Word», «да», «нет» that appear in the question itself.
  if (tt.length < SPEECH_ECHO_MIN_WORDS) return false
  const hits = tt.filter((w) => qt.has(w) || [...qt].some((q) => q.length > 3 && w.length > 3 && phraseScore(w, q) > 0.8)).length
  return hits / tt.length >= 0.6
}

export function isStopCommand(text: string): boolean {
  const quick = text.toLowerCase().replace(/[^\p{L}\s]/gu, '').trim()
  return /^(стоп|отмена|отмени|хватит|замолчи|stop|cancel|abort|enough|never ?mind)$/.test(quick)
}
