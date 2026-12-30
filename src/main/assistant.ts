import { EventEmitter } from 'events'
import { app, screen } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { spawn } from 'child_process'
import type { AppStatus, AssistantState, ChatItem, ExpectReply, HighlightTarget, PermissionRequest, Routine, Settings, ToolEvent } from '../shared/types'
import { phraseScore, normalize } from '../shared/textmatch'
import { SettingsStore, MemoryStore, RoutineStore, ThreadStore, dataDir } from './store'
import { Opencode } from './opencode'
import { JarvisMcp, Hub } from './mcp'
import { WinBridge } from './win'
import { SpeechEngine, SpeechEvent } from './speech/engine'
import { Tts, splitSentences, detectLang, speakable } from './tts'
import { Overlay } from './overlay'
import { F5Sidecar } from './f5'
import { CannedVoiceLibrary, type CannedVoiceKind } from './canned-voice'
import { resourcePath } from './paths'
import { VramMonitor, type VramSnapshot } from './vram-guard'
import { buildSystemExtra } from './agent-prompt'
import { matchFast } from './fast-commands'
import { pathsFor } from './models'
import {
  AckGuard,
  appendSpokenHistory,
  autoFollowupSeconds,
  classifyFollowupUtterance,
  followupSecondsFor,
  inferExpectReply,
  isBackchannel,
  isIgnoreReply,
  isPauseCommand,
  isQuestionEcho,
  isResumeCommand,
  isSpeechEcho,
  isStopCommand,
  resolvePostSpeechAction,
  shouldPlaySleepEarcon
} from './dialog'
import { SpeechQueue, wavMillis } from './speech-queue'
import { runRoutine as executeRoutine } from './routine-runner'
import { toolLabel as formatToolLabel } from './tool-labels'

let idSeq = 0
const uid = () => `x${Date.now().toString(36)}${(idSeq++).toString(36)}`

export interface PlayRequest {
  id: string
  wav: Buffer
  fx: boolean
  volume: number
}

/**
 * Central coordinator: wires speech engine → routines / agent → TTS, owns the assistant state machine,
 * and implements the Hub that the MCP tool server calls back into.
 */
export class Assistant extends EventEmitter implements Hub {
  readonly settingsStore = new SettingsStore()
  readonly memory = new MemoryStore()
  readonly routines = new RoutineStore()
  readonly threads = new ThreadStore()
  readonly win = new WinBridge()
  readonly overlay = new Overlay()
  private grantedThreads = new Set<string>()
  readonly tmpDir = join(dataDir(), 'tmp')
  readonly speech: SpeechEngine
  readonly tts: Tts
  readonly f5 = new F5Sidecar()
  private readonly cannedVoice = new CannedVoiceLibrary((file) => resourcePath('voice', 'canned', file))
  private vramMonitor: VramMonitor
  private voiceVramPaused = false
  private loadingClipPlayedForBoot = false
  private announceReadyOnLoad = false
  private vramSampleTimer: NodeJS.Timeout | null = null
  readonly mcp: JarvisMcp
  opencode!: Opencode

  state: AssistantState = 'idle'
  private speakingDepth = 0
  private playResolvers = new Map<string, () => void>()
  private askResolve: ((a: string) => void) | null = null
  private askId = ''
  private pendingConfirms = new Map<string, (ok: boolean) => void>()
  private sayCalledThisTurn = false
  private lastAssistantText = ''
  private lastWasVoice = false
  private busyTranscribing = false
  private commandListening = false
  private sttWatchdog: NodeJS.Timeout | null = null
  private userSpeaking = false
  private bannerMessage = ''
  private activity = ''
  private lastLang: 'ru' | 'en' = 'ru'
  private lastSpeechAt = 0
  private controlTimer: NodeJS.Timeout | null = null
  private controlOn = false
  private controlPrompt: Promise<boolean> | null = null
  private seenTools = new Set<string>()
  private stepCount = 0
  private liveSteps: NonNullable<AppStatus['steps']> = []
  private turnStartedAt = 0
  private lastItem: { kind: string; text?: string } = { kind: '' }
  private turnErrored = false
  private nudges = 0
  private lastSystem = ''
  private lastVia: 'voice' | 'text' = 'text'
  private lastUserText = ''
  private freeSwitches = 0
  private watchdog: NodeJS.Timeout | null = null
  private ackCache = new Map<string, Buffer>()
  private lastAck = ''
  private lastAckAt = 0
  private speechQueue: SpeechQueue
  private askQueue: Promise<string> = Promise.resolve('')
  private askQuestion = ''
  private ackPreparing = false
  private ackGuard = new AckGuard()
  private silentFollowup = false
  private followupSuppressed = false
  private runningRoutine = false
  private lastSpokenText = ''
  private lastSpokenAt = 0
  private lastExpectReply: ExpectReply = 'maybe'
  private inSoftFollowup = false
  private bargeDucked = false
  private bargeDuckTimer: NodeJS.Timeout | null = null
  private pendingInterruptedContext = ''
  private voiceLoadingSubtitle = false
  private voiceLoadingTimer: NodeJS.Timeout | null = null

  constructor() {
    super()
    const base = dataDir()
    this.speech = new SpeechEngine(base, () => this.settings())
    this.speech.on('event', (e: SpeechEvent) => void this.onSpeech(e))
    this.tts = new Tts(
      { piperExe: pathsFor(base).piperExe, voice: (id) => pathsFor(base).voice(id) },
      join(this.tmpDir, 'tts'),
      this.f5
    )
    this.f5.idleMinutes = this.settings().cloneIdleMinutes
    this.vramMonitor = new VramMonitor({
      isEnabled: () => this.settings().vramGuard !== false && this.isUsingF5Voice() && this.f5.available(),
      shouldPoll: () => this.f5.state === 'ready' || this.f5.state === 'starting' || this.voiceVramPaused,
      getState: () => ({ f5Loaded: this.f5.state === 'ready' || this.f5.state === 'starting', paused: this.voiceVramPaused }),
      onAction: (action, snap) => {
        if (action === 'unload') void this.unloadLocalVoiceForVram(snap)
        else void this.reloadLocalVoice('auto')
      }
    })
    this.f5.on('state', (st) => {
      if (st === 'ready') {
        this.loadingClipPlayedForBoot = false
        this.voiceVramPaused = false
        this.clearVoiceLoading()
        this.emitStatus()
        if (this.announceReadyOnLoad && !this.userSpeaking && this.speakingDepth === 0) {
          this.announceReadyOnLoad = false
          void this.playCanned('vram_on')
        }
        void this.prepareAcks()
        return
      }
      if (st === 'off') this.loadingClipPlayedForBoot = false
      this.emitStatus()
      if (st === 'error') this.clearVoiceLoading()
    })
    this.mcp = new JarvisMcp(this)
    this.speechQueue = new SpeechQueue({
      tts: this.tts,
      f5: this.f5,
      uid,
      showVoiceLoading: (lang) => this.showVoiceLoading(lang),
      clearVoiceLoading: () => this.clearVoiceLoading(),
      onSubtitle: (t) => {
        this.voiceLoadingSubtitle = false
        this.emit('subtitle', t)
      },
      onShowHighlights: (targets) => void this.overlay.show(targets),
      onClearHighlights: () => this.overlay.clear(),
      onSpoken: (t) => {
        this.lastSpokenText = appendSpokenHistory(this.lastSpokenText, t)
        this.lastSpokenAt = Date.now()
      },
      onPlay: (wav, fx, volume) => this.play({ id: uid(), wav, fx, volume }),
      onPausePlayback: () => {
        this.emit('pausePlayback')
        for (const [, r] of this.playResolvers) r()
        this.playResolvers.clear()
      },
      onResumePlayback: (id) =>
        new Promise<void>((resolve) => {
          this.playResolvers.set(id, resolve)
          this.emit('resumePlayback', id)
        }),
      onDuckPlayback: (gain) => this.emit('duckPlayback', gain),
      onMuteWait: (id, ms) =>
        new Promise<void>((r) => {
          const t = setTimeout(() => {
            this.playResolvers.delete(id)
            r()
          }, ms)
          this.playResolvers.set(id, () => {
            clearTimeout(t)
            r()
          })
        }),
      onDrainStart: () => {
        this.speakingDepth++
        this.speech.speaking(true)
        this.setState('speaking')
      },
      onDrainEnd: (spokeAny, interrupted, paused) => {
        this.speakingDepth = Math.max(0, this.speakingDepth - 1)
        this.lastSpeechAt = Date.now()
        if (spokeAny) this.lastSpokenAt = this.lastSpeechAt
        if (this.speakingDepth === 0) {
          this.setBargeDuck(false)
          this.speech.speaking(false)
          if (paused) return
          this.emit('subtitle', '')
          if (this.state === 'speaking') {
            const next = resolvePostSpeechAction(this.followupContext(interrupted))
            if (next === 'ask-listening') this.setState('listening')
            else if (next === 'thinking') this.setState('thinking')
            else if (next === 'followup') this.openFollowup()
            else this.setState('idle')
          }
        }
      }
    })
  }

  // ---------------------------------------------------------------- Hub
  settings = () => this.settingsStore.get()
  isVision = () => this.opencode?.isVision(this.settings().model) ?? false
  askVision = (jpeg: Buffer, q: string) => this.opencode.visionQuery(jpeg, q)

  async init() {
    await this.mcp.start()
    // one-time migration: existing installs move to the lighter, more accurate English recogniser
    if (!this.settings().sttV2) {
      const hasParakeet = existsSync(pathsFor(dataDir()).parakeetDir)
      this.settingsStore.set({ sttV2: true, ...(hasParakeet ? { sttModel: 'parakeet-en' as const } : {}) })
    }
    // first run with F5 installed: activate it automatically on CUDA PCs (keep Piper default on CPU-only PCs)
    this.activateCloneIfOffered()
    this.opencode = new Opencode(() => this.settings(), { mcpUrl: this.mcp.url, mcpToken: this.mcp.token }, this.threads)
    this.opencode.on('reset', () => this.emit('chatReset'))
    this.opencode.on('chat', (item: ChatItem) => {
      if (item.kind === 'assistant') this.lastAssistantText = item.text
      if (item.kind === 'tool') this.onTool(item.tool)
      // what did the model do last? (a turn that ends on a tool result / bare reasoning / "let me write the script:" stalled)
      if (item.kind === 'tool') this.lastItem = { kind: /jarvis_(say|ask)$/.test(item.tool.tool) ? 'say' : 'tool' }
      else if (item.kind === 'thinking') this.lastItem = { kind: 'thinking' }
      else if (item.kind === 'assistant') this.lastItem = { kind: 'assistant', text: item.text }
      this.emit('chat', item)
    })
    this.opencode.on('status', () => this.emitStatus())
    this.opencode.on('permission', (r: PermissionRequest) => this.onAgentPermission(r))
    this.opencode.on('error', (msg: string) => {
      this.turnErrored = true
      this.emit('chat', { id: uid(), kind: 'system', text: `⚠ ${msg}`, at: Date.now() } satisfies ChatItem)
      this.setState('error')
      setTimeout(() => this.state === 'error' && this.setState('idle'), 2500)
    })
    this.opencode.on('limit', async (l: { message: string; waitMs: number; quota: boolean; free: boolean }) => {
      console.log('[agent] provider limit / long retry:', l.message, Math.round(l.waitMs / 1000) + 's')
      // free models have separate quotas: when one is used up, move to the next free model and redo the request
      if (await this.switchFreeModel(l.waitMs)) return
      const ru = this.lastLang === 'ru'
      const hours = l.waitMs > 3_600_000 ? Math.round(l.waitMs / 3_600_000) : 0
      const when = l.waitMs > 60_000 ? (ru ? (hours ? ` (снова доступна примерно через ${hours} ч)` : ` (снова доступна через ${Math.ceil(l.waitMs / 60_000)} мин)`) : hours ? ` (available again in about ${hours} h)` : ` (available again in ${Math.ceil(l.waitMs / 60_000)} min)`) : ''
      const text = l.quota
        ? ru
          ? `${l.free ? 'Лимит бесплатной модели исчерпан' : 'У провайдера модели закончился лимит или кредиты'}${when}. Выберите другую модель или добавьте свой ключ: Настройки → ИИ-агент.`
          : `${l.free ? "The free model's usage limit is used up" : "The model provider's limit or credit ran out"}${when}. Pick another model or add your own key: Settings → AI agent.`
        : ru
          ? `Модель сейчас не отвечает, сервер повторит попытку${when}. Можно выбрать другую модель в Настройки → ИИ-агент.`
          : `The model isn't answering right now; the server will retry${when}. You can pick another model in Settings → AI agent.`
      this.turnErrored = true
      this.emit('chat', { id: uid(), kind: 'system', text: '⚠ ' + text + (l.message ? ` — ${l.message}` : ''), at: Date.now() } satisfies ChatItem)
      void this.say(l.quota ? (ru ? 'Сэр, бесплатный лимит модели исчерпан. Выберите другую модель в настройках.' : 'Sir, the free model limit is used up. Please pick another model in Settings.') : ru ? 'Сэр, модель сейчас не отвечает.' : 'Sir, the model is not responding right now.')
    })
    this.opencode.on('turnStart', () => {
      this.sayCalledThisTurn = false
      this.controlPrompt = null
      this.mcp.newTask()
      this.lastAssistantText = ''
      this.seenTools.clear()
      this.stepCount = 0
      this.liveSteps = []
      this.turnStartedAt = Date.now()
      this.turnErrored = false
      this.lastItem = { kind: '' }
      this.lastSpeechAt = Date.now()
      this.setActivity('')
      this.setState('thinking')
    })
    this.opencode.on('turnEnd', () => {
      this.liveSteps = []
      this.turnStartedAt = 0
      this.setActivity('')
      if (this.shouldContinue()) {
        void this.continueTurn()
        return
      }
      this.setControl(false)
      void this.onTurnEnd()
    })
    this.watchdog = setInterval(() => this.checkWatchdog(), 5000)

    this.speech.start()
    void this.opencode.start()
    this.prewarmVoices()
    this.emitStatus()
  }

  activateCloneIfOffered(): Settings | null {
    if (!this.f5.available() || this.settings().cloneOffered) return null
    if (this.f5.isCudaReady()) {
      return this.settingsStore.set({ cloneOffered: true, voiceRu: 'f5:jarvis', voiceEn: 'jarvis-high' })
    }
    return this.settingsStore.set({ cloneOffered: true })
  }

  prewarmVoices() {
    const s = this.settings()
    if (!s.voiceEnabled) {
      if (this.f5.state !== 'off') this.f5.stop()
      this.vramMonitor.sync()
      return
    }
    for (const v of new Set([s.voiceRu, s.voiceEn])) {
      if (this.voiceVramPaused && this.tts.isF5Voice(v)) continue
      this.tts.warm(v)
    }
    void this.prepareAcks()
    if (!this.tts.isF5Voice(s.voiceRu) && !this.tts.isF5Voice(s.voiceEn) && this.f5.state !== 'off') this.f5.stop()
    this.vramMonitor.sync()
  }

  private isUsingF5Voice(): boolean {
    const s = this.settings()
    return s.voiceEnabled && (this.tts.isF5Voice(s.voiceRu) || this.tts.isF5Voice(s.voiceEn))
  }

  syncVramGuard() {
    this.vramMonitor.sync()
    this.emitStatus()
  }

  private async playCanned(kind: CannedVoiceKind, opts: { subtitle?: boolean } = {}): Promise<boolean> {
    const s = this.settings()
    if (!s.voiceEnabled) return false
    const clip = this.cannedVoice.pick(kind)
    if (!clip) return false
    const playId = uid()
    let playTimeout: NodeJS.Timeout | null = null
    this.speakingDepth++
    this.speech.speaking(true)
    if (opts.subtitle !== false) {
      this.voiceLoadingSubtitle = false
      this.emit('subtitle', clip.text)
    }
    try {
      await Promise.race([
        this.play({ id: playId, wav: clip.wav, fx: s.voiceFx, volume: s.voiceVolume }),
        new Promise<void>((r) => {
          playTimeout = setTimeout(r, wavMillis(clip.wav) + 4000)
        })
      ])
      return true
    } catch {
      return false
    } finally {
      if (playTimeout) clearTimeout(playTimeout)
      this.speakingDepth = Math.max(0, this.speakingDepth - 1)
      if (this.speakingDepth === 0) {
        this.speech.speaking(false)
        if (opts.subtitle !== false) this.emit('subtitle', '')
      }
    }
  }

  async unloadLocalVoiceForVram(snap?: VramSnapshot): Promise<string> {
    if (this.voiceVramPaused && this.f5.state === 'off') return 'voice already unloaded'
    this.voiceVramPaused = true
    this.announceReadyOnLoad = false
    this.loadingClipPlayedForBoot = false
    this.emitStatus()
    const usedBeforeMB = snap?.usedMB ?? this.vramMonitor.latest?.usedMB ?? 0
    const ru = this.lastLang === 'ru'
    const pct = snap && snap.totalMB > 0 ? Math.round((snap.usedMB / snap.totalMB) * 100) : 0
    const msg = snap
      ? ru
        ? `🎮 Видеопамять заполнена (${pct}%) — выгружаю голос, пока отвечу текстом.`
        : `🎮 GPU memory is nearly full (${pct}%) — unloading voice and switching to text for now.`
      : ru
        ? '🎮 Выгружаю локальный голос, чтобы освободить видеопамять. Пока отвечу текстом.'
        : '🎮 Unloading local voice to free GPU memory. Replying in text for now.'
    this.emit('chat', { id: uid(), kind: 'system', text: msg, at: Date.now() } satisfies ChatItem)

    const waitEnd = Date.now() + 4000
    while (this.speakingDepth > 0 && Date.now() < waitEnd) {
      await new Promise((r) => setTimeout(r, 150))
    }
    if (this.speakingDepth === 0) {
      await this.playCanned('vram_off')
    }
    this.f5.stop()
    if (this.vramSampleTimer) clearTimeout(this.vramSampleTimer)
    if (usedBeforeMB > 0) {
      this.vramSampleTimer = setTimeout(() => {
        this.vramSampleTimer = null
        void this.vramMonitor.sampleNow().then((after) => {
          if (after) this.vramMonitor.policy.recordFreed(usedBeforeMB, after.usedMB)
        })
      }, 4000)
    }
    return 'local voice unloaded to free GPU VRAM'
  }

  async reloadLocalVoice(source: 'ui' | 'voice' | 'auto' | 'agent'): Promise<string> {
    if (!this.isUsingF5Voice() || !this.f5.available()) return 'local F5 voice is not active'
    this.voiceVramPaused = false
    this.announceReadyOnLoad = true
    if (source !== 'auto') this.vramMonitor.policy.grantManualGrace()
    this.vramMonitor.sync()
    this.emitStatus()
    const ru = this.lastLang === 'ru'
    if (this.f5.state === 'ready') {
      this.announceReadyOnLoad = false
      void this.playCanned('vram_on')
      return 'local voice is already ready'
    }
    const msg =
      source === 'auto'
        ? ru
          ? '🔊 Видеопамять освободилась — загружаю голос обратно…'
          : '🔊 GPU memory cleared — reloading local voice…'
        : ru
          ? '🔊 Загружаю локальный голос обратно…'
          : '🔊 Reloading local voice…'
    this.emit('chat', { id: uid(), kind: 'system', text: msg, at: Date.now() } satisfies ChatItem)
    if (this.f5.state === 'off') void this.f5.ensure().catch(() => {})
    if (!this.loadingClipPlayedForBoot) {
      this.loadingClipPlayedForBoot = true
      void this.playCanned('loading')
    }
    return 'reloading local voice'
  }

  controlVoiceEngine(action: 'reload' | 'unload'): Promise<string> {
    return action === 'reload' ? this.reloadLocalVoice('agent') : this.unloadLocalVoiceForVram(undefined)
  }

  // ---------------------------------------------------------------- status/state
  setState(s: AssistantState) {
    if (this.state === s) return
    this.state = s
    this.emitStatus()
  }

  status(): AppStatus {
    const miss = this.speech.missing()
    const s = this.settings()
    return {
      state: this.state,
      opencode: this.opencode?.status ?? 'starting',
      speech: miss.length ? 'missing-models' : this.speech.ready ? 'ready' : 'loading',
      tts: this.tts.available(s.voiceEn) || this.tts.available(s.voiceRu) ? 'ready' : 'missing-voice',
      listeningForWake: this.speech.ready && s.wakeEnabled,
      clone: this.f5.state,
      voiceVramPaused: this.voiceVramPaused || undefined,
      message: this.bannerMessage || undefined,
      activity: this.activity || undefined,
      steps: this.liveSteps.length ? this.liveSteps : undefined,
      turnStartedAt: this.turnStartedAt || undefined,
      controlling: this.controlOn
    }
  }

  emitStatus() {
    this.emit('status', this.status())
  }

  // ---------------------------------------------------------------- speech events
  private async onSpeech(e: SpeechEvent) {
    switch (e.type) {
      case 'ready':
        this.emitStatus()
        break
      case 'error':
        console.error('[speech]', e.error)
        this.bannerMessage = e.soft ? this.bannerMessage : 'Speech engine error'
        this.emitStatus()
        break
      case 'speech':
        this.userSpeaking = e.on
        if (e.on) this.stopAck()
        this.emit('speechActivity', e.on)
        if (!e.on && e.ms) console.log(`[speech] utt end reason=${e.reason} ms=${e.ms} peak=${e.peak}`)
        if (e.on && (this.state === 'idle')) this.emit('hint', 'hearing')
        break
      case 'partial':
        this.emit('partial', e.text)
        break
      case 'debug':
        if (e.partial?.startsWith('[smart-turn]')) console.log(e.partial)
        else if (e.gateHit || e.giga) console.log(`[speech] asr giga=${JSON.stringify(e.giga)} partial=${JSON.stringify(e.partial)} gateHit=${!!e.gateHit}`)
        break
      case 'wake':
        console.log('[speech] wake:', JSON.stringify(e.text))
        void this.opencode.wake() // the agent may be unloaded while idle: start it while the user is still talking
        this.onWake()
        break
      case 'bargeStart':
        if (this.speakingDepth === 0 || this.askResolve) break
        if (!e.isWake && !e.isControl && isSpeechEcho(e.text, this.lastSpokenText, 0)) break
        console.log('[barge] ducking on:', JSON.stringify(e.text), `wake=${e.isWake} ctrl=${e.isControl}`)
        this.setBargeDuck(true)
        break
      case 'bargeCancel':
        this.setBargeDuck(false)
        break
      case 'wakeRejected':
        console.log('[speech] wake rejected:', JSON.stringify(e.text))
        this.setBargeDuck(false)
        if (!e.bargeIn || this.speakingDepth === 0) this.backToRest()
        break
      case 'noResult':
        this.setBargeDuck(false)
        if (e.bargeIn && this.speakingDepth > 0) break
        if (this.state !== 'idle') console.log(`[speech] noResult (state=${this.state}, cmd=${this.commandListening})`)
        this.backToRest()
        break
      case 'busy':
        this.busyTranscribing = e.on
        if (this.sttWatchdog) clearTimeout(this.sttWatchdog)
        this.sttWatchdog = null
        if (e.on) {
          this.setState('transcribing')
          // safety net: never stay on "transcribing" longer than a generous decode time
          this.sttWatchdog = setTimeout(() => this.backToRest(), 45000)
        }
        break
      case 'mode':
        this.commandListening = e.mode === 'command'
        if (e.mode === 'wake' && this.askResolve && e.timedOut) this.resolveAsk('')
        if (e.mode === 'wake' && this.state === 'listening') {
          const quiet = this.silentFollowup
          this.silentFollowup = false
          console.log(`[speech] mode->wake (timedOut=${!!e.timedOut}, silent=${quiet}) -> idle`)
          if (this.speakingDepth === 0) this.emit('subtitle', '')
          this.setState('idle')
          if (shouldPlaySleepEarcon(!!e.timedOut, quiet)) this.emit('earcon', 'sleep')
        }
        break
      case 'transcript':
        console.log(`[speech] transcript text=${JSON.stringify(e.text)} raw=${JSON.stringify(e.raw)} viaWake=${e.viaWake} bargeIn=${!!e.bargeIn} lang=${e.lang} (${e.ms}ms)`)
        await this.onTranscript(e.text, e.lang, e.viaWake, !!e.bargeIn)
        break
    }
  }

  // ---------------------------------------------------------------- wake acknowledgement ("Yes, sir?")
  private static readonly ACK = {
    ru: ['Да, сэр?', 'Слушаю, сэр.', 'К вашим услугам.', 'Я весь внимание, сэр.', 'Чем могу помочь?'],
    en: ['Yes, sir?', 'At your service.', "I'm listening, sir.", 'How may I help?', 'Yes?']
  }
  private static readonly TIME_ACK = {
    morning: {
      ru: [
        'Доброе утро, сэр.',
        'Доброе утро, сэр. Слушаю вас.',
        'Доброе утро. Чем могу помочь?',
        'С добрым утром, сэр. К вашим услугам.'
      ],
      en: ['Good morning, sir.', 'Good morning, sir. Listening.', 'Good morning. How may I help?']
    },
    day: {
      ru: [
        'Добрый день, сэр.',
        'Добрый день, сэр. Слушаю вас.',
        'Добрый день. Чем могу помочь?',
        'Добрый день, сэр. К вашим услугам.'
      ],
      en: ['Good afternoon, sir.', 'Good afternoon, sir. Listening.', 'Good afternoon. How may I help?']
    },
    evening: {
      ru: [
        'Добрый вечер, сэр.',
        'Добрый вечер, сэр. Слушаю вас.',
        'Добрый вечер. Чем могу помочь?',
        'Добрый вечер, сэр. К вашим услугам.'
      ],
      en: ['Good evening, sir.', 'Good evening, sir. Listening.', 'Good evening. How may I help?']
    }
  } as const
  private static dayPeriod(hour = new Date().getHours()): 'morning' | 'day' | 'evening' {
    if (hour >= 5 && hour < 12) return 'morning'
    if (hour >= 12 && hour < 18) return 'day'
    return 'evening'
  }
  private static allAcks(): string[] {
    return [
      ...Assistant.ACK.ru,
      ...Assistant.ACK.en,
      ...Assistant.TIME_ACK.morning.ru,
      ...Assistant.TIME_ACK.morning.en,
      ...Assistant.TIME_ACK.day.ru,
      ...Assistant.TIME_ACK.day.en,
      ...Assistant.TIME_ACK.evening.ru,
      ...Assistant.TIME_ACK.evening.en
    ]
  }

  private showVoiceLoading(lang: 'ru' | 'en') {
    this.voiceLoadingSubtitle = true
    if (this.voiceLoadingTimer) clearTimeout(this.voiceLoadingTimer)
    this.emit('subtitle', lang === 'ru' ? 'Голос ещё загружается…' : 'Voice is still loading…')
    // Safety net: clear even if no state transition fires
    this.voiceLoadingTimer = setTimeout(() => this.clearVoiceLoading(), 12000)
  }

  private clearVoiceLoading() {
    if (this.voiceLoadingTimer) {
      clearTimeout(this.voiceLoadingTimer)
      this.voiceLoadingTimer = null
    }
    if (!this.voiceLoadingSubtitle) return
    this.voiceLoadingSubtitle = false
    if (this.speakingDepth === 0) this.emit('subtitle', '')
  }

  private isAckEcho(text: string): boolean {
    const t = normalize(text)
    if (!t || t.length > 60) return false
    if (Assistant.allAcks().some((a) => phraseScore(t, a) >= 0.78)) return true
    // Also catch partial headset/speaker echoes of the ACK we just spoke (never swallow single-word replies like «да»/«нет»)
    if (this.lastAck && Date.now() - this.lastAckAt < 6000) {
      const ackWords = new Set(normalize(this.lastAck).split(' ').filter(Boolean))
      const words = t.split(' ').filter(Boolean)
      if (words.length >= 2 && words.length <= ackWords.size) {
        const hits = words.filter((w) => ackWords.has(w) || [...ackWords].some((a) => a.length > 3 && w.length > 3 && phraseScore(w, a) >= 0.8)).length
        if (hits / words.length >= 0.75) return true
      }
    }
    return false
  }

  /** Pre-synthesise the acknowledgement lines (current time-of-day greetings first) so wake replies have no delay. */
  async prepareAcks() {
    if (this.ackPreparing) return
    this.ackPreparing = true
    try {
      const s = this.settings()
      const period = Assistant.dayPeriod()
      const langs: ('en' | 'ru')[] = s.sttLanguage === 'ru' ? ['ru'] : s.sttLanguage === 'en' ? ['en'] : ['en', 'ru']
      for (const lang of langs) {
        const voice = lang === 'ru' ? s.voiceRu : s.voiceEn
        if (!this.tts.available(voice)) continue
        if (this.tts.isF5Voice(voice) && this.f5.state !== 'ready') continue
        for (const line of [...Assistant.TIME_ACK[period][lang], ...Assistant.ACK[lang]]) {
          const key = `${voice}|${line}`
          if (this.ackCache.has(key)) continue
          try {
            const wav = await this.tts.synth(line, voice, s.voiceSpeed, lang)
            this.ackCache.set(key, wav)
          } catch {}
        }
      }
    } finally {
      this.ackPreparing = false
    }
  }

  private ackEligibility() {
    const s = this.settings()
    return {
      wakeAck: s.wakeAck,
      voiceEnabled: s.voiceEnabled,
      speakingDepth: this.speakingDepth,
      userSpeaking: this.userSpeaking,
      hasPendingJobs: this.speech.hasPendingJobs
    }
  }

  private followupContext(interrupted = false) {
    return {
      lastWasVoice: this.lastWasVoice,
      followupSuppressed: this.followupSuppressed,
      runningRoutine: this.runningRoutine,
      agentBusy: this.opencode?.isBusy ?? false,
      turnErrored: this.turnErrored,
      hasPendingAsk: !!this.askResolve,
      pendingConfirms: this.pendingConfirms.size,
      hasControlPrompt: !!this.controlPrompt,
      followupSeconds: this.settings().followupSeconds,
      expectReply: this.lastExpectReply,
      interrupted
    }
  }

  private setBargeDuck(duck: boolean) {
    if (this.bargeDuckTimer) {
      clearTimeout(this.bargeDuckTimer)
      this.bargeDuckTimer = null
    }
    if (duck) {
      if (!this.bargeDucked) {
        this.bargeDucked = true
        this.emit('duckPlayback', 0.1)
      }
      this.bargeDuckTimer = setTimeout(() => this.setBargeDuck(false), 5000)
      return
    }
    if (this.bargeDucked) {
      this.bargeDucked = false
      this.emit('duckPlayback', 1)
    }
  }

  private pauseSpeaking(withWakeEarcon = false) {
    const ru = this.lastLang === 'ru'
    this.setBargeDuck(false)
    if (!this.speechQueue.pause(this.lastExpectReply)) return
    this.silentFollowup = true
    this.inSoftFollowup = false
    this.commandListening = true
    this.speech.listenFor(Math.max(this.settings().followupSeconds, 8))
    this.setState('listening')
    this.emit('subtitle', ru ? 'На паузе — скажите «продолжай»' : 'Paused — say "continue"')
    if (withWakeEarcon) this.emit('wake')
  }

  private resumeSpeaking(): boolean {
    if (!this.speechQueue.hasPaused()) return false
    this.silentFollowup = false
    this.inSoftFollowup = false
    this.commandListening = false
    this.speech.cancelListen()
    this.setBargeDuck(false)
    return this.speechQueue.resume()
  }

  private openFollowup() {
    if (this.commandListening && this.state === 'listening') return
    const secs = followupSecondsFor(this.lastExpectReply, this.settings().followupSeconds)
    console.log(`[dialog] followup expect=${this.lastExpectReply} secs=${secs}`)
    if (secs <= 0) {
      this.inSoftFollowup = false
      this.setState('idle')
      return
    }
    this.inSoftFollowup = this.lastExpectReply === 'maybe'
    this.silentFollowup = true
    this.commandListening = true
    this.speech.listenFor(secs)
    this.setState('listening')
  }

  private stopAck() {
    const playId = this.ackGuard.interrupt()
    if (!playId) return
    this.emit('stopPlayback', playId)
    const r = this.playResolvers.get(playId)
    this.playResolvers.delete(playId)
    r?.()
  }

  /** Say "Yes, sir?" (or a time-of-day greeting) the moment the wake word is confirmed, so the user knows Jarvis heard them. */
  async ack(langHint = '') {
    const s = this.settings()
    const epoch = this.ackGuard.begin(this.ackEligibility())
    if (epoch === null) return
    const lang: 'ru' | 'en' = langHint === 'ru' || langHint === 'en' ? langHint : this.lastLang
    this.lastLang = lang
    const voice = lang === 'ru' ? s.voiceRu : s.voiceEn
    let wav: Buffer | undefined
    let label = ''
    let playId = ''
    let started = false
    let playTimeout: NodeJS.Timeout | null = null
    try {
      if (this.tts.available(voice)) {
        const period = Assistant.dayPeriod()
        const longPause = !this.lastAckAt || Date.now() - this.lastAckAt > 20 * 60_000
        const useGreeting = longPause || Math.random() < 0.35
        const source = useGreeting ? Assistant.TIME_ACK[period][lang] : Assistant.ACK[lang]
        const lines = source.filter((l) => l !== this.lastAck)
        const line = lines[Math.floor(Math.random() * lines.length)] ?? source[0]
        wav = this.ackCache.get(`${voice}|${line}`)
        if (!wav) {
          if (this.tts.isF5Voice(voice) && this.f5.state !== 'ready') {
            this.showVoiceLoading(lang)
            return
          }
          // not pre-built yet (e.g. time of day rolled over): synthesise on the fly and warm the rest
          if (this.tts.available(voice)) wav = await Promise.race([this.tts.synth(line, voice, s.voiceSpeed, lang), new Promise<undefined>((r) => setTimeout(r, 2500))])
          if (useGreeting) void this.prepareAcks()
        }
        label = line
      }
      playId = uid()
      if (!wav || !this.ackGuard.startPlayback(epoch, playId, this.ackEligibility())) return
      started = true
      this.lastAck = label
      this.lastAckAt = Date.now()
      this.speakingDepth++
      this.speech.speaking(true)
      this.voiceLoadingSubtitle = false
      this.emit('subtitle', label)
      await Promise.race([
        this.play({ id: playId, wav, fx: s.voiceFx, volume: s.voiceVolume }),
        new Promise<void>((r) => {
          playTimeout = setTimeout(r, wavMillis(wav!) + 4000)
        })
      ])
    } catch (e) {
      console.warn('[ack] failed', (e as Error).message)
    } finally {
      if (playTimeout) clearTimeout(playTimeout)
      if (started) {
        const { completedNaturally } = this.ackGuard.finish(playId, epoch)
        this.speakingDepth = Math.max(0, this.speakingDepth - 1)
        if (this.speakingDepth === 0) {
          this.speech.speaking(false)
          this.emit('subtitle', '')
          // Refresh the command listening window AFTER the greeting finishes so the greeting doesn't eat the user's time
          if (completedNaturally && this.commandListening && this.state === 'listening') {
            this.speech.listenFor(s.followupSeconds)
          }
        }
      }
    }
  }

  /** Leave wake/listening/transcribing without a result: back to listening if a command is awaited, else idle. */
  private backToRest() {
    if (this.state === 'wake' || this.state === 'listening' || this.state === 'transcribing') {
      this.setState(this.commandListening ? 'listening' : 'idle')
    }
  }

  private onWake() {
    this.silentFollowup = false
    if (this.speakingDepth > 0) this.stopSpeaking()
    this.emit('wake')
    this.setState('listening')
  }

  private async onTranscript(text: string, lang: string, viaWake = false, bargeIn = false) {
    text = text.trim()
    if (bargeIn) {
      this.setBargeDuck(false)
      if (!viaWake && isSpeechEcho(text, this.lastSpokenText, 0)) {
        console.log('[barge] echo ignored:', JSON.stringify(text))
        return
      }
      if (!viaWake && isBackchannel(text)) {
        console.log('[barge] backchannel ignored:', JSON.stringify(text))
        return
      }
      if (isStopCommand(text)) {
        await this.abortTask()
        return
      }
      if (isPauseCommand(text) || (viaWake && text.length < 2)) {
        this.pauseSpeaking(viaWake)
        return
      }
      this.pendingInterruptedContext = this.lastSpokenText.slice(-180)
      if (this.speakingDepth > 0) this.stopSpeaking()
      await this.handleCommand(text, 'voice', lang, viaWake)
      return
    }
    if (!this.askResolve && this.isAckEcho(text)) {
      // Jarvis heard his own "Yes, sir" through the speakers — not a command
      this.commandListening = true
      this.speech.listenFor(this.settings().followupSeconds)
      this.setState('listening')
      return
    }
    if (!viaWake && !this.askResolve && isSpeechEcho(text, this.lastSpokenText, Date.now() - this.lastSpokenAt)) {
      this.commandListening = true
      this.speech.listenFor(autoFollowupSeconds(this.settings().followupSeconds))
      this.setState('listening')
      return
    }
    this.silentFollowup = false
    if (this.askResolve) {
      if (this.isQuestionEcho(text)) {
        // engine.ts exits command mode on every transcript — re-open it so Jarvis keeps waiting for the real answer!
        this.commandListening = true
        this.speech.listenFor(this.settings().followupSeconds + 15)
        this.setState('listening')
        return
      }
      this.resolveAsk(text)
      this.setState('thinking')
      return
    }
    this.commandListening = false
    if (viaWake && this.speechQueue.hasPaused() && isResumeCommand(text)) {
      this.resumeSpeaking()
      return
    }
    if (!text || text.length < 2) {
      // only the wake word was said — keep listening for the actual command, and confirm out loud that we heard it
      this.commandListening = true
      this.speech.listenFor(this.settings().followupSeconds)
      this.setState('listening')
      if (viaWake) void this.ack(lang)
      return
    }
    if (!viaWake) {
      const intent = classifyFollowupUtterance(text, this.lastExpectReply, this.speechQueue.hasPaused())
      if (intent === 'resume') {
        this.resumeSpeaking()
        return
      }
      if (intent === 'thanks' || intent === 'farewell') {
        this.inSoftFollowup = false
        this.lastWasVoice = true
        this.lastLang = lang === 'ru' || /[а-яё]/i.test(text) ? 'ru' : 'en'
        this.emit('chat', { id: uid(), kind: 'user', text, at: Date.now(), via: 'voice' } satisfies ChatItem)
        const ru = this.lastLang === 'ru'
        const reply =
          intent === 'thanks'
            ? ru
              ? Math.random() < 0.5 ? 'Всегда к вашим услугам, сэр.' : 'Рад помочь, сэр.'
              : Math.random() < 0.5 ? 'Always at your service, sir.' : 'My pleasure, sir.'
            : ru
              ? /ночи/i.test(text) ? 'Доброй ночи, сэр.' : 'До встречи, сэр.'
              : /night/i.test(text) ? 'Good night, sir.' : 'Goodbye, sir.'
        void this.say(reply, [], { expectReply: 'no' })
        return
      }
      if (intent === 'silent-close') {
        console.log('[dialog] closed on ack:', JSON.stringify(text))
        this.inSoftFollowup = false
        this.speechQueue.clearPaused()
        this.speech.cancelListen()
        this.setState('idle')
        return
      }
    }
    if (viaWake && this.settings().wakeAck === 'always') void this.ack(lang)
    await this.handleCommand(text, 'voice', lang, viaWake)
  }

  /** Entry point for anything the user says or types. */
  async handleCommand(text: string, via: 'voice' | 'text', lang = '', viaWake = false) {
    this.silentFollowup = false
    const softFollowup = via === 'voice' && !viaWake && this.inSoftFollowup
    const interruptedContext = this.pendingInterruptedContext
    this.inSoftFollowup = false
    this.pendingInterruptedContext = ''
    this.lastSpokenText = ''
    this.turnErrored = false
    this.lastWasVoice = via === 'voice'
    this.lastLang = lang === 'ru' || /[а-яё]/i.test(text) ? 'ru' : 'en'
    this.speechQueue.clearPaused()
    if (this.settings().wakeAck !== 'always') this.ackGuard.interrupt()
    if (this.speakingDepth > 0) this.stopSpeaking()
    const supersededTask = this.opencode.isBusy
    if (supersededTask) {
      this.mcp.computer.cancel() // a new request supersedes the running one: drop any queued clicks/keys
      await this.opencode.abort()
    }
    // Reset after aborting a superseded turn so its turnEnd cannot suppress follow-up for the new turn.
    this.followupSuppressed = false
    this.emit('chat', { id: uid(), kind: 'user', text, at: Date.now(), via } satisfies ChatItem)

    const curS = this.settings()
    const targetVoice = this.lastLang === 'ru' ? curS.voiceRu : curS.voiceEn
    if (curS.voiceEnabled && this.tts.isF5Voice(targetVoice) && this.f5.state !== 'ready' && !this.voiceVramPaused) {
      if (this.f5.state === 'off') void this.f5.ensure().catch(() => {})
      const msg = this.lastLang === 'ru' ? '⏳ Голос Джарвиса ещё загружается — отвечу текстом, пока он не готов.' : '⏳ Jarvis voice is still loading — I will reply in text until it is ready.'
      this.emit('chat', { id: uid(), kind: 'system', text: msg, at: Date.now() } satisfies ChatItem)
      this.showVoiceLoading(this.lastLang)
      if (!this.loadingClipPlayedForBoot) {
        this.loadingClipPlayedForBoot = true
        this.announceReadyOnLoad = true
        void this.playCanned('loading', { subtitle: false })
      }
    }

    if (isStopCommand(text)) {
      this.followupSuppressed = true
      this.commandListening = false
      this.speech.cancelListen()
      this.mcp.computer.cancel()
      await this.opencode.abort()
      this.stopSpeaking()
      this.setState('idle')
      return
    }

    const quick = text.toLowerCase().replace(/[^\p{L}\s]/gu, '').trim()

    if (/^(новый (диалог|чат|разговор)|начни (с начала|заново|сначала)|забудь (разговор|диалог|всё что было)|new (chat|conversation|thread)|start (over|fresh)|forget (this|the) (chat|conversation))$/.test(quick)) {
      await this.opencode.newThread()
      this.emit('chat', { id: uid(), kind: 'system', text: '✦ New conversation', at: Date.now() } satisfies ChatItem)
      void this.say(/[а-яё]/.test(quick) ? 'Начинаем с чистого листа, сэр.' : 'A clean slate, sir.')
      return
    }

    // instant commands (volume, media keys, desktop, voice engine) never wait for the model
    const fast = matchFast(text)
    if (fast) {
      if (fast.kind === 'voice') {
        void this.controlVoiceEngine(fast.action as 'reload' | 'unload')
        return
      }
      try {
        if (fast.kind === 'volume') await this.win.call('volume', { action: fast.action, level: fast.level, step: fast.step })
        else if (fast.kind === 'media') await this.win.call('keys', { keys: { play_pause: 'playpause', next: 'nexttrack', previous: 'prevtrack' }[fast.action] })
        else await this.win.call('desktop', { action: fast.action })
        this.emit('chat', { id: uid(), kind: 'system', text: '⚡ ' + fast.say[this.lastLang === 'ru' ? 0 : 1], at: Date.now() } satisfies ChatItem)
        if (via === 'voice' && fast.kind !== 'media') void this.say(fast.say[this.lastLang === 'ru' ? 0 : 1], [], { expectReply: 'no', isFastCommand: true })
        return
      } catch (e: any) {
        console.warn('[fast] failed, falling back to the agent:', e?.message || e)
      }
    }

    await this.autoThread()

    const r = this.matchRoutine(text)
    if (r) {
      this.emit('chat', { id: uid(), kind: 'system', text: `▶ ${r.name}`, at: Date.now() } satisfies ChatItem)
      this.setState('thinking')
      this.runningRoutine = true
      try {
        await this.runRoutine(r)
      } finally {
        this.runningRoutine = false
        this.setState('idle')
      }
      return
    }

    try {
      const s = this.settings()
      const displays = screen.getAllDisplays().map((d) => `${Math.round(d.size.width * d.scaleFactor)}x${Math.round(d.size.height * d.scaleFactor)}`)
      const system = buildSystemExtra({
        memory: this.memory.promptBlock(),
        routines: this.routines.list(),
        lang: lang === 'ru' || /[а-яё]/i.test(text) ? 'Russian' : 'English',
        via,
        screen: displays.join(' + '),
        vision: this.isVision(),
        time: new Date().toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' }),
        custom: s.customSystemPrompt,
        connectors: (s.connectors ?? []).filter((c) => c.enabled).map((c) => c.id),
        interruptedContext: interruptedContext || undefined,
        supersededTask: supersededTask || undefined,
        softFollowup: softFollowup || undefined
      })
      this.nudges = 0
      this.lastSystem = system
      this.lastVia = via
      this.lastUserText = text
      this.freeSwitches = 0
      await this.opencode.send(text, system, via)
    } catch (e: any) {
      this.emit('chat', { id: uid(), kind: 'system', text: `⚠ ${e?.message || e}`, at: Date.now() } satisfies ChatItem)
      this.setState('idle')
    }
  }

  /** preferred order of OpenCode's free models (all handle tools); anything else that is free comes after */
  private static FREE_ORDER = ['deepseek-v4.1-flash-free', 'glm-5.3-flash-free', 'mimo-v2.6-flash-free', 'nemotron-3-ultra-free', 'beam-free', 'flint-40b-free', 'nemotron-3.5-lightning-free']

  /** The current free model hit its limit: remember that, switch to the next usable free model and re-send the request. */
  private async switchFreeModel(waitMs: number): Promise<boolean> {
    const cur = this.settings().model
    if (!/^opencode\/.+-free$/.test(cur) || !this.lastUserText || this.freeSwitches >= 3) return false
    const now = Date.now()
    const blocked = { ...(this.settings().freeBlocked ?? {}) }
    for (const [k, until] of Object.entries(blocked)) if (until < now) delete blocked[k]
    blocked[cur] = now + Math.max(waitMs, 30 * 60_000)
    this.settingsStore.set({ freeBlocked: blocked })
    const models = await this.opencode.listModels(true).catch(() => [])
    const free = models.filter((m) => m.provider === 'opencode' && m.free && !/-vl-/.test(m.id)).map((m) => m.id)
    const rank = (id: string) => {
      const i = Assistant.FREE_ORDER.indexOf(id.replace(/^opencode\//, ''))
      return i < 0 ? 99 : i
    }
    const next = free.filter((id) => id !== cur && !(blocked[id] > now)).sort((a, b) => rank(a) - rank(b))[0]
    if (!next) return false
    this.freeSwitches++
    this.settingsStore.set({ model: next })
    const name = (id: string) => models.find((m) => m.id === id)?.name ?? id.replace(/^opencode\//, '')
    const ru = this.lastLang === 'ru'
    this.emit('chat', { id: uid(), kind: 'system', text: ru ? `↻ Лимит модели «${name(cur)}» исчерпан — переключаюсь на «${name(next)}» и повторяю запрос.` : `↻ "${name(cur)}" hit its free limit — switching to "${name(next)}" and retrying.`, at: now } satisfies ChatItem)
    // let the aborted turn finish, then ask again with the new model
    for (let i = 0; i < 50 && this.opencode.isBusy; i++) await new Promise((r) => setTimeout(r, 100))
    try {
      await this.opencode.send(this.lastUserText, this.lastSystem, this.lastVia)
    } catch (e: any) {
      this.emit('chat', { id: uid(), kind: 'system', text: `⚠ ${e?.message || e}`, at: Date.now() } satisfies ChatItem)
      return false
    }
    return true
  }

  /** Long pause since the last message → start a fresh conversation so old context doesn't bleed into new tasks. */
  private async autoThread() {
    const mins = this.settings().autoNewThreadMinutes
    const cur = this.threads.current
    if (!mins || !cur || !cur.title) return
    if (Date.now() - cur.updatedAt > mins * 60_000) {
      await this.opencode.newThread()
      this.emit('chat', { id: uid(), kind: 'system', text: '✦ New conversation (long pause)', at: Date.now() } satisfies ChatItem)
    }
  }

  private matchRoutine(text: string): Routine | null {
    let best: { r: Routine; score: number } | null = null
    for (const r of this.routines.list()) {
      for (const p of r.phrases) {
        const sc = phraseScore(text, p)
        if (sc >= 0.82 && sc > (best?.score ?? 0)) best = { r, score: sc }
      }
    }
    return best?.r ?? null
  }

  /**
   * Free models sometimes end a turn in the middle of a job ("Let me write the script:" and then nothing, or right after a
   * tool result). If the last thing the model did was not a final answer, push it once or twice to carry on.
   */
  private shouldContinue(): boolean {
    if (this.opencode.aborted || this.turnErrored || this.nudges >= 2 || this.stepCount < 1) return false
    if (this.askResolve || this.pendingConfirms.size > 0 || this.controlPrompt) return false
    const li = this.lastItem
    if (li.kind === 'tool' || li.kind === 'thinking') return true
    if (li.kind !== 'assistant') return false
    const t = (li.text || '').trim()
    if (!t || /[?？]\s*$/.test(t)) return false
    const tail = t.split(/(?<=[.!?…])\s+/).pop() || ''
    return /[:：…]\s*$/.test(t) || /\b(let me|i'll|i will|i need to|now i|let's|попробую|давайте|сделаю|создам|напишу|запущу|сейчас (я )?(создам|напишу|попробую|запущу|сделаю|открою|нажму))\b/i.test(tail)
  }

  private async continueTurn() {
    this.nudges++
    const ru = this.lastLang === 'ru'
    this.emit('chat', { id: uid(), kind: 'system', text: ru ? '↻ Не закончил — продолжаю…' : '↻ Unfinished — continuing…', at: Date.now() } satisfies ChatItem)
    try {
      await this.opencode.send(
        '[auto-continue] You stopped before the job was finished. Do the next step NOW with a tool call (do not just describe it). If the task is complete, call jarvis_say with the real result; if it is impossible, say why with jarvis_say.',
        this.lastSystem,
        this.lastVia
      )
    } catch (e: any) {
      this.emit('chat', { id: uid(), kind: 'system', text: `⚠ ${e?.message || e}`, at: Date.now() } satisfies ChatItem)
      this.setControl(false)
      void this.onTurnEnd()
    }
  }

  private async onTurnEnd() {
    if (this.opencode?.aborted) this.followupSuppressed = true
    if (!this.sayCalledThisTurn && isIgnoreReply(this.lastAssistantText)) {
      console.log('[dialog] passive follow-up ignored by LLM')
      this.followupSuppressed = true
      this.inSoftFollowup = false
      if (this.speakingDepth === 0) this.setState('idle')
      return
    }
    // Weaker models sometimes forget to call jarvis_say — speak the response so voice requests aren't truncated.
    if (!this.followupSuppressed && this.lastWasVoice && !this.sayCalledThisTurn && this.lastAssistantText.trim()) {
      const gist = this.lastAssistantText
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[*_`#>\[\]()]/g, '')
        .trim()
      if (gist && gist.length <= 4000) await this.say(gist)
      else {
        const first = splitSentences(gist)[0] ?? ''
        if (first) await this.say(first)
      }
    }
    if (this.speakingDepth === 0) {
      const next = resolvePostSpeechAction(this.followupContext(false))
      if (next === 'followup') this.openFollowup()
      else if (next === 'ask-listening') this.setState('listening')
      else if (!this.commandListening) this.setState('idle')
    }
  }

  // ---------------------------------------------------------------- speaking
  /**
   * Continuous sentence-level speech pipeline: callers (jarvis_say) return immediately while sentences stream and
   * prefetch across both long single-call texts and back-to-back jarvis_say calls with zero gaps or thinking flicker.
   */
  say(text: string, highlights: HighlightTarget[] = [], opts: { silent?: boolean; expectReply?: ExpectReply; isFastCommand?: boolean } = {}): Promise<void> {
    if (!opts.silent) this.sayCalledThisTurn = true
    const clean = speakable(text)
    if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return Promise.resolve()
    const sentences = splitSentences(clean)
    if (!sentences.length) return Promise.resolve()
    if (!opts.silent || opts.expectReply !== undefined) {
      this.lastExpectReply = inferExpectReply(clean, opts.expectReply, opts.isFastCommand)
      console.log(`[dialog] say expect=${this.lastExpectReply} explicit=${opts.expectReply ?? 'auto'}`)
    }

    const s = this.settings()
    const lang = detectLang(clean)
    let voice = lang === 'ru' ? s.voiceRu : s.voiceEn
    if (!this.tts.available(voice)) voice = lang === 'ru' ? 'ru_RU-jarvis-medium' : 'jarvis-high'
    if (!this.tts.available(voice)) voice = lang === 'ru' ? 'jarvis-high' : 'ru_RU-jarvis-medium'
    this.lastSpeechAt = Date.now()
    this.emit('chat', { id: uid(), kind: 'say', text: clean, at: Date.now() } satisfies ChatItem)

    if (this.tts.isF5Voice(voice) && (this.voiceVramPaused || this.f5.state !== 'ready')) {
      if (!this.voiceVramPaused && this.f5.state === 'off' && s.voiceEnabled) {
        void this.f5.ensure().catch(() => {})
      }
      return Promise.resolve()
    }

    const ok = s.voiceEnabled && this.tts.available(voice)

    return this.speechQueue.enqueue(sentences, {
      lang,
      voice,
      speed: s.voiceSpeed,
      fx: s.voiceFx,
      volume: s.voiceVolume,
      ok,
      highlights
    })
  }

  private play(req: PlayRequest) {
    return new Promise<void>((resolve) => {
      this.playResolvers.set(req.id, resolve)
      this.emit('play', req)
    })
  }

  onPlayEnded(id: string) {
    const r = this.playResolvers.get(id)
    this.playResolvers.delete(id)
    r?.()
  }

  /** Stop button / abort IPC: cancel the agent turn and any in-flight computer actions. */
  async abortTask() {
    this.followupSuppressed = true
    this.silentFollowup = false
    this.commandListening = false
    this.speech.cancelListen()
    this.mcp.computer.cancel()
    await this.opencode.abort()
    this.stopSpeaking()
    this.setControl(false)
    this.setState('idle')
  }

  stopSpeaking() {
    this.setBargeDuck(false)
    this.ackGuard.interrupt()
    this.speechQueue.cancel()
    this.emit('stopPlayback')
    for (const [, r] of this.playResolvers) r()
    this.playResolvers.clear()
    this.overlay.clear()
  }

  highlight(targets: HighlightTarget[], ttlMs = 8000) {
    void this.overlay.show(targets, ttlMs)
  }
  clearHighlight() {
    this.overlay.clear()
  }

  // ---------------------------------------------------------------- ask / permissions
  /**
   * Ask the user something out loud. One question at a time (concurrent asks used to overwrite each other and hang).
   * The microphone opens IMMEDIATELY — an answer given while Jarvis is still reading the question is not lost — and the
   * answer can also be tapped / typed on the HUD or in the chat; whichever comes first closes the card everywhere.
   */
  ask(question: string, options?: string[], timeoutSec = 25): Promise<string> {
    const run = () => this.askNow(question, options, timeoutSec)
    const p = this.askQueue.then(run, run)
    this.askQueue = p.catch(() => '')
    return p
  }

  private async askNow(question: string, options: string[] | undefined, timeoutSec: number): Promise<string> {
    const ru = this.lastLang === 'ru'
    const id = 'ask-' + uid()
    this.askId = id
    this.askQuestion = question
    const req: PermissionRequest = {
      id,
      kind: 'question',
      title: question,
      options,
      hint: ru ? 'Можно ответить голосом — я слушаю' : "You can answer by voice — I'm listening"
    }
    this.emit('permission', req)
    let timer: NodeJS.Timeout | null = null
    const answered = new Promise<string>((resolve) => {
      this.askResolve = resolve
      timer = setTimeout(() => this.askId === id && this.resolveAsk(''), (timeoutSec + 12) * 1000)
    })
    this.commandListening = true
    this.speech.listenFor(timeoutSec + 12)
    this.setState('listening')
    void this.say(question, [], { silent: true }).catch(() => {})
    const a = await answered
    if (timer) clearTimeout(timer)
    this.askQuestion = ''
    if (this.speakingDepth > 0) this.stopSpeaking() // answered before the question was finished
    this.speech.cancelListen()
    this.emit('permissionClose', id)
    return a
  }

  /** True when a transcript is just the microphone picking up Jarvis reading the question aloud. */
  private isQuestionEcho(text: string): boolean {
    const elapsedMs = this.speakingDepth > 0 ? 0 : Date.now() - this.lastSpokenAt
    return isQuestionEcho(text, this.askQuestion, elapsedMs)
  }

  private resolveAsk(a: string) {
    const r = this.askResolve
    this.askResolve = null
    this.askId = ''
    r?.(a)
  }

  /** Reply from the UI to either an agent permission/question or a jarvis_ask card. */
  async replyPermission(id: string, answer: 'once' | 'always' | 'reject' | string[] | string) {
    if (id.startsWith('ask-')) {
      this.speech.cancelListen()
      this.resolveAsk(Array.isArray(answer) ? answer.join(', ') : String(answer))
      return
    }
    const confirm = this.pendingConfirms.get(id)
    if (confirm) {
      this.pendingConfirms.delete(id)
      confirm(answer === 'once' || answer === 'always')
      return
    }
    await this.opencode.replyPermission(id, answer as any)
  }

  private onAgentPermission(r: PermissionRequest) {
    const mode = this.settings().permissionMode
    if (r.kind === 'permission' && mode === 'full-auto') {
      void this.opencode.replyPermission(r.id, 'once')
      return
    }
    this.emit('permission', r)
    if (this.lastWasVoice) void this.say(r.kind === 'question' ? r.title : `Permission needed: ${r.title}. Allow?`).catch(() => {})
  }

  /**
   * Computer use needs the user's OK — once per task. The question is spoken and shown as a card; the answer can be
   * voice ("да"/"нет") or a click. Full-autonomy mode skips the prompt but still shows the glow.
   */
  async confirmControl(_what: string): Promise<boolean> {
    const tid = this.threads.current?.id ?? 'none'
    if (this.settings().permissionMode === 'full-auto' || this.grantedThreads.has(tid)) {
      this.touchControl()
      return true
    }
    if (!this.controlPrompt) {
      this.controlPrompt = (async () => {
        const ru = this.lastLang === 'ru'
        const q = ru ? 'Мне нужно смотреть на экран и управлять мышью и клавиатурой. Разрешаете на этот чат?' : 'I need to see your screen and control the mouse and keyboard. Allow for this chat?'
        const opts = ru ? ['Разрешить для чата', 'Отклонить'] : ['Allow for this chat', 'Deny']
        const ans = await this.ask(q, opts, 20)
        const ok = /^(да|разреш|давай|ок|окей|конечно|валяй|можно|yes|yeah|allow|ok|okay|sure|go|do it|proceed)/i.test(ans.trim())
        if (ok) this.grantedThreads.add(tid)
        if (!ok) void this.say(ru ? 'Понял, управление отклонено.' : 'Understood, control declined.', [], { expectReply: 'no' })
        return ok
      })()
    }
    const ok = await this.controlPrompt
    if (ok) this.touchControl()
    return ok
  }

  /** (Re)arm the glow: stays on while control tools keep being used, fades 7 s after the last one. */
  private touchControl() {
    this.setControl(true)
    if (this.controlTimer) clearTimeout(this.controlTimer)
    this.controlTimer = setTimeout(() => this.setControl(false), 7000)
  }

  private setControl(on: boolean) {
    if (this.controlTimer && !on) clearTimeout(this.controlTimer)
    if (this.controlOn === on) return
    this.controlOn = on
    const ru = this.lastLang === 'ru'
    void this.overlay.setControl(on, ru ? 'управляет компьютером · Ctrl+Alt+K — стоп' : 'is controlling your PC · Ctrl+Alt+K to stop')
    this.emitStatus()
  }

  /** Emergency stop (global hotkey): cancel the task, silence, drop permissions, kill the glow. */
  emergencyStop() {
    this.followupSuppressed = true
    this.silentFollowup = false
    this.commandListening = false
    this.speech.cancelListen()
    this.mcp.computer.cancel()
    this.grantedThreads.clear()
    this.controlPrompt = null
    void this.opencode.abort()
    this.stopSpeaking()
    this.setControl(false)
    this.setState('idle')
    this.emit('chat', { id: uid(), kind: 'system', text: '■ Stopped', at: Date.now() } satisfies ChatItem)
  }

  // ---------------------------------------------------------------- progress narration + watchdog
  private setActivity(a: string) {
    if (this.activity === a) return
    this.activity = a
    this.emitStatus()
  }

  private onTool(t: ToolEvent) {
    const name = t.tool.replace(/^jarvis_/, '')
    if (name === 'say' || name === 'ask') return
    // keep a short rolling list of what is being done, for the live step view
    {
      const label = this.toolLabel(name, t).replace(/…(\s·.*)?$/, '').replace(/\s·\sшаг\s\d+$|\s·\sstep\s\d+$/, '')
      const status = t.status === 'completed' ? 'done' : t.status === 'error' ? 'fail' : 'run'
      const i = this.liveSteps.findIndex((x) => x.id === t.id)
      const step = { id: t.id, label, status: status as 'run' | 'done' | 'fail', ms: t.ms }
      if (i >= 0) this.liveSteps[i] = step
      else this.liveSteps = [...this.liveSteps, step].slice(-6)
      this.emitStatus()
    }
    if (t.status === 'running' || t.status === 'pending') {
      if (t.status === 'running' && !this.seenTools.has(t.id)) this.stepCount++
      this.setActivity(this.toolLabel(name, t))
      if (t.status === 'running' && !this.seenTools.has(t.id)) {
        this.seenTools.add(t.id)
        // the model forgot to talk during a long task: say something short ourselves
        const quiet = Date.now() - this.lastSpeechAt
        if (this.lastWasVoice && this.speakingDepth === 0 && !this.askResolve && quiet > 16000 && this.opencode.isBusy) {
          void this.say(this.toolLabel(name, t, true), [], { silent: true })
        }
      }
    } else if (this.opencode.isBusy) {
      const ru = this.lastLang === 'ru'
      const n = this.stepCount
      this.setActivity(t.status === 'error' ? (ru ? 'Не вышло — пробую иначе…' : 'That failed — trying another way…') : ru ? `Разбираю результат${n ? ` · шаг ${n}` : ''}…` : `Reviewing the result${n ? ` · step ${n}` : ''}…`)
    }
  }

  /** Human-readable "what I'm doing right now" line built from the tool and its real arguments. */
  private toolLabel(name: string, t: ToolEvent, spoken = false): string {
    return formatToolLabel(name, t, this.lastLang, this.stepCount, spoken)
  }

  /** Abort turns that went silent for too long (hung tool, lost event stream) instead of staying on "working" forever. */
  private checkWatchdog() {
    const waiting = this.askResolve || this.pendingConfirms.size > 0 || this.controlPrompt
    if (!this.opencode?.isBusy || waiting || this.speakingDepth > 0) return
    if (Date.now() - this.opencode.lastEventAt > 150_000) {
      this.followupSuppressed = true
      this.silentFollowup = false
      this.commandListening = false
      this.speech.cancelListen()
      this.mcp.computer.cancel()
      void this.opencode.abort()
      this.setControl(false)
      this.emit('chat', { id: uid(), kind: 'system', text: this.lastLang === 'ru' ? '⚠ Задача зависла — остановил' : '⚠ Task stalled — stopped', at: Date.now() } satisfies ChatItem)
      this.setState('idle')
    }
  }

  // ---------------------------------------------------------------- routines
  runRoutine(r: Routine): Promise<string> {
    return executeRoutine(r, {
      win: this.win,
      computer: this.mcp.computer,
      say: (text) => this.say(text),
      powershell: (cmd) => this.powershell(cmd),
      runAgentTask: (prompt) => this.runAgentTask(prompt)
    })
  }

  private runAgentTask(prompt: string) {
    return new Promise<void>((resolve) => {
      const done = () => {
        this.opencode.off('turnEnd', done)
        resolve()
      }
      this.opencode.on('turnEnd', done)
      void this.handleCommand(prompt, 'text').catch(done)
    })
  }

  powershell(cmd: string, timeout = 60000): Promise<string> {
    return new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true })
      let out = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (out += d))
      const t = setTimeout(() => {
        p.kill()
        reject(new Error('timeout'))
      }, timeout)
      p.on('close', () => {
        clearTimeout(t)
        resolve(out.trim())
      })
      p.on('error', reject)
    })
  }

  // ---------------------------------------------------------------- manual controls
  toggleListen() {
    this.silentFollowup = false
    if (this.state === 'listening') {
      this.commandListening = false
      this.speech.cancelListen()
      this.setState('idle')
      return
    }
    if (this.speakingDepth > 0) this.stopSpeaking()
    this.emit('wake')
    this.commandListening = true
    this.speech.listenFor(this.settings().followupSeconds)
    this.setState('listening')
    void this.ack()
  }

  async dispose() {
    if (this.watchdog) clearInterval(this.watchdog)
    if (this.sttWatchdog) clearTimeout(this.sttWatchdog)
    if (this.controlTimer) clearTimeout(this.controlTimer)
    if (this.voiceLoadingTimer) clearTimeout(this.voiceLoadingTimer)
    if (this.bargeDuckTimer) clearTimeout(this.bargeDuckTimer)
    if (this.vramSampleTimer) clearTimeout(this.vramSampleTimer)
    this.watchdog = this.sttWatchdog = this.controlTimer = this.voiceLoadingTimer = this.bargeDuckTimer = this.vramSampleTimer = null
    this.vramMonitor.stop()
    this.speechQueue.cancel()
    this.speech.dispose()
    this.tts.dispose()
    this.f5.stop()
    this.win.dispose()
    this.overlay.dispose()
    this.mcp.stop()
    await this.opencode?.stop()
  }
}
