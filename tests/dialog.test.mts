import test from 'node:test'
import assert from 'node:assert/strict'
import { JARVIS_PROMPT, buildSystemExtra } from '../src/main/agent-prompt.ts'
import {
  isCommandNoise
} from '../src/main/speech/asr.ts'
import {
  UtteranceEndpointer,
  computeEndMs,
  isQuietFrame,
  utteranceCapMs,
  VAD_MIN_SILENCE_SEC
} from '../src/main/speech/endpointing.ts'
import {
  AckGuard,
  appendSpokenHistory,
  autoFollowupSeconds,
  canStartAck,
  classifyFollowupUtterance,
  countMeaningfulBargeWords,
  followupSecondsFor,
  inferExpectReply,
  isBackchannel,
  isBargeControlPhrase,
  isIgnoreReply,
  isPauseCommand,
  isQuestionEcho,
  isResumeCommand,
  isSpeechEcho,
  isStopCommand,
  resolvePostSpeechAction,
  shouldPlaySleepEarcon,
  type AckEligibility,
  type FollowupContext
} from '../src/main/dialog.ts'

const CHUNK_MS = 32 // 512 samples @ 16 kHz

function feed(
  ep: UtteranceEndpointer,
  opts: { ms: number; rms: number; detected: boolean; mode: 'wake' | 'command'; wakeHit: boolean; startUttMs?: number }
): { ended: boolean; endedAtMs: number; uttMs: number } {
  const steps = Math.ceil(opts.ms / CHUNK_MS)
  let uttMs = opts.startUttMs ?? 0
  for (let i = 1; i <= steps; i++) {
    uttMs += CHUNK_MS
    const r = ep.step({
      rms: opts.rms,
      detected: opts.detected,
      mode: opts.mode,
      wakeHit: opts.wakeHit,
      chunkMs: CHUNK_MS,
      uttDurationMs: uttMs
    })
    if (r.shouldEnd) return { ended: true, endedAtMs: i * CHUNK_MS, uttMs }
  }
  return { ended: false, endedAtMs: -1, uttMs }
}

const baseAck: AckEligibility = {
  wakeAck: 'always',
  voiceEnabled: true,
  speakingDepth: 0,
  userSpeaking: false,
  hasPendingJobs: false
}

const baseFollowup: FollowupContext = {
  lastWasVoice: true,
  followupSuppressed: false,
  runningRoutine: false,
  agentBusy: false,
  turnErrored: false,
  hasPendingAsk: false,
  pendingConfirms: 0,
  hasControlPrompt: false,
  followupSeconds: 7
}

test('endpointing: VAD silence increased to avoid mid-phrase cuts', () => {
  assert.ok(VAD_MIN_SILENCE_SEC >= 1.2)
})

test('endpointing: command mode survives a 700 ms pause and ends after ~1.25 s silence', () => {
  const ep = new UtteranceEndpointer()
  const s1 = feed(ep, { ms: 800, rms: 0.08, detected: true, mode: 'command', wakeHit: false })
  assert.equal(s1.ended, false)

  const pause = feed(ep, { ms: 700, rms: 0.001, detected: false, mode: 'command', wakeHit: false, startUttMs: s1.uttMs })
  assert.equal(pause.ended, false, '700 ms pause inside command must not end utterance')

  const s2 = feed(ep, { ms: 800, rms: 0.08, detected: true, mode: 'command', wakeHit: false, startUttMs: pause.uttMs })
  assert.equal(s2.ended, false)

  const tail = feed(ep, { ms: 1350, rms: 0.001, detected: false, mode: 'command', wakeHit: false, startUttMs: s2.uttMs })
  assert.equal(tail.ended, true, 'utterance should end after ~1.25 s trailing silence')
  assert.ok(tail.endedAtMs >= 1150 && tail.endedAtMs <= 1350)
})

test('endpointing: long command dictation adapts patience up to 1.5 s', () => {
  const ep = new UtteranceEndpointer()
  const speech = feed(ep, { ms: 7500, rms: 0.08, detected: true, mode: 'command', wakeHit: false })
  assert.equal(speech.ended, false)

  const pause = feed(ep, { ms: 1300, rms: 0.001, detected: false, mode: 'command', wakeHit: false, startUttMs: speech.uttMs })
  assert.equal(pause.ended, false, '1.3 s breath during long dictation must survive')

  const tail = feed(ep, { ms: 300, rms: 0.001, detected: false, mode: 'command', wakeHit: false, startUttMs: pause.uttMs })
  assert.equal(tail.ended, true, '1.5+ s silence should finish long dictation')
})

test('endpointing: wake mode does not cut breath right after Jarvis wake word', () => {
  const epHit = new UtteranceEndpointer()
  const wake = feed(epHit, { ms: 600, rms: 0.08, detected: true, mode: 'wake', wakeHit: true })
  const breath = feed(epHit, { ms: 700, rms: 0.001, detected: false, mode: 'wake', wakeHit: true, startUttMs: wake.uttMs })
  assert.equal(breath.ended, false, '700 ms breath after wakeHit must not end utterance')
  assert.equal(utteranceCapMs('wake', true), 70_000)
  assert.equal(utteranceCapMs('wake', false), 12_000)

  const epNoHit = new UtteranceEndpointer()
  const w2 = feed(epNoHit, { ms: 600, rms: 0.08, detected: true, mode: 'wake', wakeHit: false })
  const b2 = feed(epNoHit, { ms: 650, rms: 0.001, detected: false, mode: 'wake', wakeHit: false, startUttMs: w2.uttMs })
  assert.equal(b2.ended, false, '650 ms breath before wakeHit must not cut off')
})

test('endpointing: soft syllable while VAD detects speech is not treated as quiet', () => {
  assert.equal(isQuietFrame(true, 0.016, 0.1), false)
  assert.equal(isQuietFrame(true, 0.01, 0.1), true)
  assert.equal(isQuietFrame(false, 0.05, 0.1), true)
})

test('ack guard: suppresses ack when user is speaking or next job is queued', () => {
  assert.equal(canStartAck(baseAck), true)
  assert.equal(canStartAck({ ...baseAck, userSpeaking: true }), false)
  assert.equal(canStartAck({ ...baseAck, hasPendingJobs: true }), false)
  assert.equal(canStartAck({ ...baseAck, speakingDepth: 1 }), false)
  assert.equal(canStartAck({ ...baseAck, wakeAck: 'off' }), false)
  assert.equal(canStartAck({ ...baseAck, voiceEnabled: false }), false)

  const guard = new AckGuard()
  assert.equal(guard.begin({ ...baseAck, userSpeaking: true }), null)
  assert.equal(guard.begin({ ...baseAck, hasPendingJobs: true }), null)
})

test('ack guard: interrupts ack during synthesis and during playback cleanly', () => {
  const guard = new AckGuard()

  // User starts speaking during async ack synthesis
  const epoch1 = guard.begin(baseAck)
  assert.notEqual(epoch1, null)
  assert.equal(guard.interrupt(), null)
  assert.equal(guard.startPlayback(epoch1!, 'p1', baseAck), false)

  // User starts speaking during active ack playback
  const epoch2 = guard.begin(baseAck)
  assert.notEqual(epoch2, null)
  assert.equal(guard.startPlayback(epoch2!, 'p2', baseAck), true)
  assert.equal(guard.isPlaying, true)
  assert.equal(guard.interrupt(), 'p2')
  assert.equal(guard.isPlaying, false)
  assert.deepEqual(guard.finish('p2', epoch2!), { completedNaturally: false })

  // Uninterrupted ack finishes naturally
  const epoch3 = guard.begin(baseAck)
  assert.notEqual(epoch3, null)
  assert.equal(guard.startPlayback(epoch3!, 'p3', baseAck), true)
  assert.deepEqual(guard.finish('p3', epoch3!), { completedNaturally: true })
})

test('followup: opens automatically after completed voice response without sleep earcon', () => {
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, interrupted: false }), 'followup')
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, agentBusy: true, interrupted: false }), 'thinking')
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, hasPendingAsk: true, interrupted: false }), 'ask-listening')
  assert.equal(shouldPlaySleepEarcon(true, true), false)
  assert.equal(shouldPlaySleepEarcon(true, false), true)
  assert.equal(shouldPlaySleepEarcon(false, false), false)
  assert.equal(autoFollowupSeconds(7), 5.6)
  assert.equal(autoFollowupSeconds(10), 8)
  assert.equal(autoFollowupSeconds(0), 0)
})

test('followup: stays idle on stop, abort, error, text input, routine, or disabled timeout', () => {
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, interrupted: true }), 'idle')
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, followupSuppressed: true, interrupted: false }), 'idle')
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, turnErrored: true, interrupted: false }), 'idle')
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, lastWasVoice: false, interrupted: false }), 'idle')
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, runningRoutine: true, interrupted: false }), 'idle')
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, followupSeconds: 0, interrupted: false }), 'idle')

  assert.equal(isStopCommand('Стоп!'), true)
  assert.equal(isStopCommand('отмена'), true)
  assert.equal(isStopCommand('хватит'), true)
  assert.equal(isStopCommand('stop'), true)
  assert.equal(isStopCommand('открой браузер'), false)
})

test('echo filter: drops own response echo but keeps short and new user replies', () => {
  const spoken = appendSpokenHistory('', 'Готово, сэр. В комнате двадцать два градуса.')
  assert.equal(isSpeechEcho('в комнате двадцать два градуса', spoken, 1200), true)
  assert.equal(isSpeechEcho('готово сэр', spoken, 800), true)
  assert.equal(isSpeechEcho('да', spoken, 500), false)
  assert.equal(isSpeechEcho('спасибо', spoken, 500), false)
  assert.equal(isSpeechEcho('дальше', spoken, 500), false)
  assert.equal(isSpeechEcho('а завтра какая погода', spoken, 500), false)
  assert.equal(isSpeechEcho('в комнате двадцать два градуса', spoken, 6000), false)

  // Unordered words scattered far apart inside a long spoken reply must NOT be dropped as echo
  const longSpoken = appendSpokenHistory('', 'Хорошо, я могу рассказать ещё одну короткую историю о старом маяке на севере. Сегодня тихо, и море спокойно, а завтра ожидаются осадки. Как скажете, сэр.')
  assert.equal(isSpeechEcho('еще историю', longSpoken, 1000), false)
  assert.equal(isSpeechEcho('как дела', longSpoken, 1000), false)
})

test('command noise filter ignores punctuation and single-letter artifacts', () => {
  assert.equal(isCommandNoise(''), true)
  assert.equal(isCommandNoise('.'), true)
  assert.equal(isCommandNoise('Д.'), true)
  assert.equal(isCommandNoise('А.'), true)
  assert.equal(isCommandNoise('П'), true)
  assert.equal(isCommandNoise('да'), false)
  assert.equal(isCommandNoise('1'), false)
  assert.equal(isCommandNoise('50'), false)
  assert.equal(isCommandNoise('стоп'), false)
  assert.equal(isCommandNoise('открой стим'), false)
})

test('prompt: instructs jarvis_say to spell Russian numbers as inflected words', () => {
  assert.match(JARVIS_PROMPT, /минус двести тридцать два/)
  assert.match(JARVIS_PROMPT, /тридцать один/)
  assert.match(JARVIS_PROMPT, /сорок три тысячи четыреста тридцать четыре/)
  assert.doesNotMatch(JARVIS_PROMPT, /you have 2 Robux/)
})

test('turn-taking: inferExpectReply and followupSecondsFor', () => {
  assert.equal(inferExpectReply('Открыть ещё что-нибудь?', undefined, false), 'yes')
  assert.equal(inferExpectReply('Могу попробовать другое зеркало.', undefined, false), 'yes')
  assert.equal(inferExpectReply('Steam запущен, сэр.', undefined, false), 'no')
  assert.equal(inferExpectReply('Стим запущен, сэр.', undefined, false), 'no')
  assert.equal(inferExpectReply('Открыл Firefox, сэр.', undefined, false), 'no')
  assert.equal(inferExpectReply('Готово, сэр.', undefined, true), 'no')
  assert.equal(inferExpectReply('Любой текст?', 'no', false), 'no')
  assert.equal(inferExpectReply('Как скажете, сэр. Если захотите вернуться — я рядом.', 'maybe'), 'no')
  assert.equal(inferExpectReply('Сегодня в Москве облачно и плюс двенадцать градусов.'), 'maybe')

  assert.equal(followupSecondsFor('no', 7), 0)
  assert.equal(followupSecondsFor('maybe', 7), 3.85)
  assert.equal(followupSecondsFor('maybe', 15), 4.5)
  assert.equal(followupSecondsFor('maybe', 4), 3)
  assert.equal(followupSecondsFor('yes', 7), 7)
  assert.equal(followupSecondsFor('yes', 4), 7)
  assert.equal(followupSecondsFor('yes', 0), 0)
  assert.equal(resolvePostSpeechAction({ ...baseFollowup, expectReply: 'no', interrupted: false }), 'idle')
})

test('turn-taking: classifyFollowupUtterance handles close, thanks, farewell, pause/resume', () => {
  assert.equal(classifyFollowupUtterance('продолжай', 'maybe', true), 'resume')
  assert.equal(classifyFollowupUtterance('дальше', 'maybe', false), 'command')
  assert.equal(classifyFollowupUtterance('спасибо большое', 'maybe', false), 'thanks')
  assert.equal(classifyFollowupUtterance('спокойной ночи', 'yes', false), 'farewell')
  assert.equal(classifyFollowupUtterance('стоп', 'yes', true), 'stop')
  assert.equal(classifyFollowupUtterance('нет спасибо', 'yes', false), 'silent-close')
  assert.equal(classifyFollowupUtterance('Да нет, нет, нет.', 'yes', false), 'silent-close')
  assert.equal(classifyFollowupUtterance('Не-не-не, ничего, ничего', 'maybe', false), 'silent-close')
  assert.equal(classifyFollowupUtterance('Да нет, нет, о рассказе как раз.', 'yes', false), 'command')
  assert.equal(classifyFollowupUtterance('понял', 'maybe', false), 'silent-close')
  assert.equal(classifyFollowupUtterance('хорошо', 'yes', false), 'command')
  assert.equal(classifyFollowupUtterance('открой телеграм', 'maybe', false), 'command')
})

test('barge-in classifiers: backchannels, pause/resume, control stems, word count, ignore', () => {
  assert.equal(isBackchannel('угу'), true)
  assert.equal(isBackchannel('ага'), true)
  assert.equal(isBackchannel('mhm'), true)
  assert.equal(isBackchannel('открой браузер'), false)

  assert.equal(isPauseCommand('подожди'), true)
  assert.equal(isPauseCommand('Погоди, погоди'), true)
  assert.equal(isPauseCommand('Сейчас вообще. Погоди, погоди'), true)
  assert.equal(isPauseCommand('секундочку'), true)
  assert.equal(isPauseCommand('hold on'), true)
  assert.equal(isPauseCommand('подожди я хочу спросить'), false)

  assert.equal(isResumeCommand('продолжай'), true)
  assert.equal(isResumeCommand('Ладно, продолжай'), true)
  assert.equal(isResumeCommand('давай дальше'), true)
  assert.equal(isResumeCommand('go on'), true)

  assert.equal(isBargeControlPhrase('пауз'), true)
  assert.equal(isBargeControlPhrase('стоп'), true)
  assert.equal(isBargeControlPhrase('привет как дела'), false)

  assert.equal(countMeaningfulBargeWords('угу'), 0)
  assert.equal(countMeaningfulBargeWords('а'), 0)
  assert.equal(countMeaningfulBargeWords('открой стим'), 2)

  assert.equal(isIgnoreReply('[IGNORE]'), true)
  assert.equal(isIgnoreReply('ignore'), true)
  assert.equal(isIgnoreReply('Обычный ответ'), false)
})

test('endpointing: bargeHit uses snappier silence threshold', () => {
  assert.ok(computeEndMs('wake', 500, false, true) >= 750 && computeEndMs('wake', 500, false, true) <= 1050)
  assert.ok(computeEndMs('wake', 500, false, true) < computeEndMs('wake', 500, true, false))
})

test('echo filter: catches truncated streaming last word and misheard onset word', () => {
  assert.equal(isSpeechEcho('слушаю сэр да', 'Слушаю, сэр. Далеко на север.', 0), true)
  assert.equal(isSpeechEcho('слушаю сэр нет', 'Слушаю, сэр. Далеко на север.', 0), false)
  assert.equal(isSpeechEcho('ну на северном берегу', 'На северном берегу стоял маяк.', 0), true)
  assert.equal(isSpeechEcho('нет лучше скажи сколько', 'На северном берегу стоял маяк.', 0), false)
})

test('question echo filter: catches delayed echo after speech ends but keeps single-word choices', () => {
  const q = 'Сохранить файл в PDF или в Word?'
  assert.equal(isQuestionEcho('Сохранить файл в PDF или Vt', q, 0), true)
  assert.equal(isQuestionEcho('Сохранить файл в PDF или Vt', q, 1800), true)
  assert.equal(isQuestionEcho('Сохранить файл в PDF или Vt', q, 6500), false)
  assert.equal(isQuestionEcho('PDF', q, 0), false)
  assert.equal(isQuestionEcho('Word', q, 500), false)
  assert.equal(isQuestionEcho('Да', 'Удалить файл, да или нет?', 0), false)
})

test('prompt: supersededTask tells agent to ignore cancelled previous request', () => {
  const sys = buildSystemExtra({
    memory: '',
    routines: [],
    lang: 'Russian',
    via: 'voice',
    screen: '1920x1080',
    vision: false,
    time: 'now',
    custom: '',
    supersededTask: true
  })
  assert.match(sys, /\[Cancelled request\]/)
  assert.match(sys, /Do NOT answer or continue it/i)
})
