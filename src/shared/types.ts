export type Lang = 'ru' | 'en'
export type AssistantState = 'idle' | 'wake' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'error'
export type OrbStyle = 'holo' | 'radar'
export type BargeInMode = 'off' | 'wake' | 'free'
export type ExpectReply = 'yes' | 'maybe' | 'no'

export interface Settings {
  apiKey: string
  model: string // "providerID/modelID"
  wakePhrases: string[] // extra wake aliases, lowercase
  wakeEnabled: boolean
  wakeSensitivity: number // 0..1, fuzzy threshold strictness
  interfaceLang: Lang | 'auto'
  micDeviceId: string
  sttModel: 'parakeet-en' | 'whisper-base' | 'whisper-small' | 'whisper-turbo'
  sttLanguage: 'auto' | Lang
  voiceEnabled: boolean
  voiceRu: string
  voiceEn: string
  voiceSpeed: number
  voiceVolume: number
  voiceFx: boolean
  hotkey: string
  accent: string
  orbStyle: OrbStyle
  theme: 'dark' | 'light' | 'system'
  autoStart: boolean
  startMinimized: boolean
  permissionMode: 'ask' | 'safe-auto' | 'full-auto'
  showSubtitles: boolean
  hudCorner: 'br' | 'bl' | 'tr' | 'tl' | 'custom'
  /** always = keep the floating orb visible, active = show only while listening / thinking / speaking */
  hudMode: 'always' | 'active'
  /** floating orb diameter in px (80..260) */
  hudSize: number
  /** custom HUD position across the screen work area (0..100%) when hudCorner === 'custom' */
  hudX: number
  hudY: number
  cwd: string
  followupSeconds: number
  bargeInMode: BargeInMode
  aecLoopback: boolean
  smartTurnEnabled: boolean
  autoNewThreadMinutes: number
  /** unload the agent server after this many idle minutes (0 = keep it running) */
  agentIdleMinutes: number
  /** free opencode models that hit their usage limit → when they are usable again (ms epoch) */
  freeBlocked: Record<string, number>
  /** ask = tell me and let me download, auto = download in the background, off = never check */
  autoUpdate: 'ask' | 'auto' | 'off'
  visionModel: string
  cloneOffered: boolean
  customProvider: { enabled: boolean; name: string; baseURL: string; apiKey: string; models: string }
  /** MCP connectors (Gmail, Calendar, GitHub, Notion, …): extra tools for the agent */
  connectors: ConnectorConfig[]
  cloneIdleMinutes: number
  vramGuard: boolean
  sttV2: boolean
  wakeAck: 'always' | 'wake-only' | 'off'
  customSystemPrompt: string
  wakeSound: boolean
  setupDone: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  apiKey: '',
  model: 'opencode/deepseek-v4.1-flash-free',
  wakePhrases: ['джарвис', 'jarvis'],
  wakeEnabled: true,
  wakeSensitivity: 0.6,
  interfaceLang: 'auto',
  micDeviceId: 'default',
  sttModel: 'parakeet-en',
  sttLanguage: 'auto',
  voiceEnabled: true,
  voiceRu: 'ru_RU-jarvis-medium',
  voiceEn: 'jarvis-high',
  voiceSpeed: 1,
  voiceVolume: 0.9,
  voiceFx: true,
  hotkey: 'Control+Alt+J',
  accent: '#38d6ff',
  orbStyle: 'holo',
  theme: 'dark',
  autoStart: false,
  startMinimized: false,
  permissionMode: 'safe-auto',
  showSubtitles: true,
  hudCorner: 'br',
  hudMode: 'always',
  hudSize: 150,
  hudX: 100,
  hudY: 100,
  cwd: '',
  followupSeconds: 7,
  bargeInMode: 'free',
  aecLoopback: true,
  smartTurnEnabled: true,
  autoNewThreadMinutes: 45,
  agentIdleMinutes: 10,
  freeBlocked: {},
  autoUpdate: 'ask',
  visionModel: 'auto',
  cloneOffered: false,
  customProvider: { enabled: false, name: 'Custom', baseURL: '', apiKey: '', models: '' },
  connectors: [],
  cloneIdleMinutes: 10,
  vramGuard: true,
  sttV2: false,
  wakeAck: 'always',
  customSystemPrompt: '',
  wakeSound: true,
  setupDone: false
}

export interface Thread {
  id: string
  sessionId: string
  title: string
  createdAt: number
  updatedAt: number
}

export interface ThreadState {
  threads: Thread[]
  currentId: string
}

export interface UpdateState {
  status: 'idle' | 'checking' | 'uptodate' | 'available' | 'downloading' | 'downloaded' | 'error' | 'unsupported'
  current: string
  version?: string
  notes?: string
  percent?: number
  bytesPerSecond?: number
  checkedAt?: number
  error?: string
}

export interface ConnectorConfig {
  /** lower-case id, also the prefix of the tool names the agent sees (gmail_search…) */
  id: string
  name: string
  preset?: string
  type: 'remote' | 'local'
  url?: string
  /** local servers: command line (quotes allowed) */
  command?: string
  headers: Record<string, string>
  env: Record<string, string>
  oauth?: { clientId?: string; clientSecret?: string; scope?: string }
  /** remote server authenticates with a key in `headers`, never try OAuth */
  noOAuth?: boolean
  enabled: boolean
}

export interface ConnectorStatus {
  status: 'connected' | 'disabled' | 'failed' | 'needs_auth' | 'needs_client_registration' | 'unknown'
  error?: string
}

export interface ProviderInfo {
  id: string
  name: string
  env: string[]
  connected: boolean
  models: number
}

export interface ModelInfo {
  id: string // providerID/modelID
  name: string
  free: boolean
  vision: boolean
  provider: string
}

export interface ToolEvent {
  id: string
  tool: string
  title?: string
  status: 'pending' | 'running' | 'completed' | 'error'
  input?: unknown
  output?: string
  startedAt?: number
  ms?: number
}

export type ChatItem =
  | { id: string; kind: 'user'; text: string; at: number; via: 'voice' | 'text' }
  | { id: string; kind: 'assistant'; text: string; at: number; done: boolean }
  | { id: string; kind: 'tool'; tool: ToolEvent; at: number }
  | { id: string; kind: 'say'; text: string; at: number }
  | { id: string; kind: 'thinking'; text: string; at: number; done: boolean; ms?: number }
  | { id: string; kind: 'system'; text: string; at: number }

export interface PermissionRequest {
  id: string
  kind: 'permission' | 'question'
  title: string
  detail?: string
  options?: string[]
  multiple?: boolean
  hint?: string
}

export interface Routine {
  id: string
  name: string
  phrases: string[]
  steps: RoutineStep[]
  createdAt: number
  updatedAt: number
}

/** `after`: pause in ms after the step (input delay) */
export type RoutineStep = (
  | { type: 'say'; text: string }
  | { type: 'open'; target: string } // app / url / file
  | { type: 'run'; command: string } // powershell command
  | { type: 'keys'; keys: string; scan?: boolean } // e.g. "ctrl+shift+t", "ctrl+a delete"
  | { type: 'type'; text: string; charDelay?: number }
  | { type: 'wait'; ms: number }
  | { type: 'click'; text?: string; x?: number; y?: number; button?: 'left' | 'right' | 'middle'; count?: number } // visible text or screen point
  | { type: 'move'; x: number; y: number }
  | { type: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount: number; x?: number; y?: number }
  | { type: 'hold'; keys: string; ms: number; scan?: boolean }
  | { type: 'focus'; target: string } // window title / app name
  | { type: 'agent'; prompt: string } // free-form task handled by the agent
) & { after?: number }

export interface MemoryItem {
  id: string
  text: string
  tags: string[]
  createdAt: number
  pinned: boolean
}

export interface HighlightTarget {
  x: number
  y: number
  w: number
  h: number
  label?: string
  shape?: 'box' | 'circle' | 'arrow' | 'underline'
}

export interface ModelAsset {
  id: string
  name: string
  kind: 'vad' | 'wake' | 'stt' | 'tts'
  sizeMB: number
  required: boolean
  installed: boolean
  note?: string
}

export interface SetupProgress {
  id: string
  phase: 'downloading' | 'extracting' | 'installing' | 'skipped' | 'done' | 'error'
  received: number
  total: number
  detail?: string
  error?: string
}

export interface PythonCandidate {
  path: string
  version: string
  major: number
  minor: number
  patch: number
  arch: 'x64' | 'x86' | 'arm64' | 'unknown'
  source: 'jarvis-venv' | 'jarvis-portable' | 'system-py' | 'system-path'
}

export interface PythonStatus {
  status: 'ok' | 'missing' | 'incompatible'
  recommended: string
  minVersion: string
  maxVersion: string
  compatible?: PythonCandidate
  found: PythonCandidate[]
  reason?: string
}

export type StorageMode = 'appdata' | 'portable' | 'custom'

export interface StorageInfo {
  appDir: string
  dataDir: string
  configDir?: string
  mode: StorageMode
  usedBytes: number
  freeBytes: number
  defaultAppData: string
  isPackaged: boolean
}

export interface StoragePickResult {
  canceled: boolean
  targetDir?: string
  freeBytes?: number
  error?: string
}

export interface StorageMoveProgress {
  phase: 'preparing' | 'copying' | 'verifying' | 'restarting' | 'error'
  copiedBytes: number
  totalBytes: number
  detail?: string
  error?: string
}

export interface AppStatus {
  state: AssistantState
  opencode: 'starting' | 'ready' | 'error' | 'stopped' | 'sleeping'
  speech: 'loading' | 'ready' | 'error' | 'missing-models'
  tts: 'ready' | 'missing-voice' | 'error'
  listeningForWake: boolean
  message?: string
  activity?: string
  /** the last steps of the running task (newest last) and when the task started */
  steps?: { id: string; label: string; status: 'run' | 'done' | 'fail'; ms?: number }[]
  turnStartedAt?: number
  controlling?: boolean
  clone?: 'off' | 'starting' | 'ready' | 'error'
  voiceVramPaused?: boolean
}

export const IPC = {
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  settingsChanged: 'settings:changed',
  status: 'status',
  chat: 'chat:item',
  chatReset: 'chat:reset',
  threads: 'threads:list',
  threadNew: 'threads:new',
  threadSwitch: 'threads:switch',
  threadDelete: 'threads:delete',
  threadRename: 'threads:rename',
  threadsChanged: 'threads:changed',
  chatHistory: 'chat:history',
  sendText: 'chat:send',
  abort: 'chat:abort',
  models: 'models:list',
  modelAssets: 'assets:list',
  modelDownload: 'assets:download',
  modelProgress: 'assets:progress',
  permission: 'permission:request',
  permissionReply: 'permission:reply',
  permissionClose: 'permission:close',
  audioChunk: 'audio:chunk',
  micLevel: 'audio:level',
  transcript: 'stt:transcript',
  ttsPlay: 'tts:play',
  ttsStop: 'tts:stop',
  ttsDuck: 'tts:duck',
  ttsPause: 'tts:pause',
  ttsResume: 'tts:resume',
  ttsEnded: 'tts:ended',
  ttsLevel: 'tts:level',
  routines: 'routines:list',
  routinesSave: 'routines:save',
  routinesDelete: 'routines:delete',
  routinesRun: 'routines:run',
  routinesChanged: 'routines:changed',
  memory: 'memory:list',
  memoryAdd: 'memory:add',
  memoryDelete: 'memory:delete',
  memoryPin: 'memory:pin',
  memoryChanged: 'memory:changed',
  highlight: 'overlay:highlight',
  highlightClear: 'overlay:clear',
  toggleListen: 'listen:toggle',
  window: 'window:action',
  openPath: 'shell:openPath',
  subtitle: 'hud:subtitle',
  statusGet: 'status:get',
  pythonCheck: 'python:check',
  storageInfo: 'storage:info',
  storagePick: 'storage:pick',
  storageMove: 'storage:move',
  appOpenLogs: 'app:openLogs',
  appOpenUrl: 'app:openUrl',
  appInfo: 'app:info',
  updateState: 'update:state',
  updateClose: 'update:close',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  agentWake: 'agent:wake',
  connectorsStatus: 'connectors:status',
  connectorsAuth: 'connectors:auth',
  connectorsReconnect: 'connectors:reconnect',
  providersList: 'providers:list',
  providersConnect: 'providers:connect',
  providersDisconnect: 'providers:disconnect',
  voiceExtra: 'voice:extra',
  voicePreview: 'voice:preview',
  voiceReload: 'voice:reload',
  ocrLangs: 'ocr:langs',
  micLog: 'mic:log',
  assetsChanged: 'assets:changed',
  pythonChanged: 'python:changed',
  storageProgress: 'storage:progress',
  updateChanged: 'update:changed',
  audioEarcon: 'audio:earcon',
  overlayControl: 'overlay:control'
} as const

export interface JarvisApi {
  invoke: (channel: string, ...args: any[]) => Promise<any>
  send: (channel: string, ...args: any[]) => void
  on: (channel: string, cb: (...args: any[]) => void) => () => void
}
