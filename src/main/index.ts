import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, screen, session, shell, Tray } from 'electron'
import { dirname, join, resolve } from 'path'
import { existsSync } from 'fs'
import { IPC, type PythonStatus, type Settings, type SetupProgress, type StorageInfo, type StoragePickResult } from '../shared/types'
import { Assistant } from './assistant'
import { configDir, dataDir, setDataDir } from './store'
import { listAssets, installAsset } from './models'
import { detectPythonAsync } from './python-check'
import { migratePortableConfigsToAppData, normalizeTargetAppDir, resolveConfigDir, resolveStoragePath, validateAppMoveTarget } from './storage'
import { getDriveFreeBytes, measureAppFolderBytesAsync, migrateAppFolder, spawnPostQuitAppMoveFinish } from './storage-migrate'
import { rendererUrl, preloadPath, resourcePath } from './paths'
import { initLogging, logDir } from './log'
import { Updater } from './updater'

// Configs, memory, routines, chats, opencode sessions, and logs always live in AppData so updates/reinstalls keep them.
// Heavy models and F5 runtime live in activeStorage.dataDir (portable folder next to Jarvis.exe when chosen).
const defaultAppData = join(app.getPath('appData'), 'Jarvis')
const exeDir = app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath()
const activeConfigDir = resolveConfigDir({
  defaultAppData,
  isPackaged: app.isPackaged,
  envUserData: process.env.JARVIS_USERDATA
})
const activeStorage = resolveStoragePath({
  exeDir,
  defaultUserData: defaultAppData,
  isPackaged: app.isPackaged,
  envUserData: process.env.JARVIS_USERDATA
})
app.setPath('userData', activeConfigDir)
setDataDir(activeStorage.dataDir)
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}
const migratedConfigs = migratePortableConfigsToAppData(activeStorage.dataDir, activeConfigDir)
app.setName('Jarvis')
initLogging()
if (migratedConfigs.length) {
  console.log(`[storage] migrated configs to AppData: ${migratedConfigs.join(', ')}`)
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
// memory: network and audio services run inside the main process instead of two extra processes.
// (No process-per-site: sharing one renderer between the opaque main window and the transparent HUD / overlay makes
// those windows paint an opaque background on Windows — the whole screen went dark during computer use.)
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess,ChromeWideEchoCancellation')
app.commandLine.appendSwitch('disable-features', 'AudioServiceOutOfProcess,SpareRendererForSitePerProcess,CalculateNativeWinOcclusion,WebRtcHideLocalIpsWithMdns')

let assistant: Assistant
let mainWin: BrowserWindow | null = null
let hudWin: BrowserWindow | null = null
let tray: Tray | null = null
let updateWin: BrowserWindow | null = null
/** small frameless Jarvis-styled window for updates (replaces system dialogs) */
function showUpdateWindow() {
  if (updateWin && !updateWin.isDestroyed()) {
    updateWin.show()
    updateWin.focus()
    return
  }
  updateWin = new BrowserWindow({
    width: 560,
    height: 300,
    useContentSize: true,
    frame: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    // transparent so only the rounded card is drawn (an opaque frameless window has square corners)
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    title: 'Jarvis',
    icon: resourcePath('icon.png'),
    webPreferences: { preload: preloadPath() }
  })
  void updateWin.loadURL(rendererUrl('update.html'))
  updateWin.once('ready-to-show', () => updateWin?.show())
  updateWin.on('closed', () => (updateWin = null))
}
const updater = new Updater({ show: showUpdateWindow })

const sanitizeSettingsForHelper = (s: Settings): Settings => ({
  ...s,
  apiKey: '',
  customProvider: { ...s.customProvider, apiKey: '' },
  connectors: []
})
const all = () => [mainWin, hudWin, updateWin].filter((w): w is BrowserWindow => !!w && !w.isDestroyed())
const broadcast = (ch: string, ...args: unknown[]) => all().forEach((w) => w.webContents.send(ch, ...args))
const toMain = (ch: string, ...args: unknown[]) => {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, ...args)
}
const toUi = (ch: string, ...args: unknown[]) => [mainWin, hudWin].forEach((w) => w && !w.isDestroyed() && w.webContents.send(ch, ...args))
const broadcastSettings = (s: Settings) => {
  const safe = sanitizeSettingsForHelper(s)
  for (const w of all()) {
    w.webContents.send(IPC.settingsChanged, w === mainWin ? s : safe)
  }
  assistant?.overlay.send(IPC.settingsChanged, safe)
}

function iconImage() {
  const p = resourcePath('icon.png')
  return existsSync(p) ? nativeImage.createFromPath(p) : nativeImage.createEmpty()
}

function createMain() {
  const s = assistant.settings()
  mainWin = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: false,
    backgroundColor: '#05080d',
    title: 'Jarvis',
    icon: iconImage(),
    webPreferences: { preload: preloadPath(), backgroundThrottling: false }
  })
  mainWin.on('ready-to-show', () => {
    if (!s.startMinimized) mainWin?.show()
  })
  // closing to the tray DESTROYS the window (≈200 MB of renderer memory); showMain() rebuilds it from main-process state
  mainWin.on('closed', () => {
    mainWin = null
    syncHud()
  })
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // the HUD would sit on top of the main window, so it only shows while the main window is not in use
  for (const ev of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore', 'move', 'resize', 'maximize', 'unmaximize'] as const) mainWin.on(ev as any, syncHud)
  void mainWin.loadURL(rendererUrl('index.html'))
}

/** Windows drops TOPMOST on a window when its style flags change (focusable / click-through) or when another topmost window
 *  (video players, games, taskbar thumbnails) is raised: re-assert it at the highest level every time the HUD is touched. */
function raiseHud() {
  if (!hudWin || hudWin.isDestroyed() || !hudWin.isVisible()) return
  hudWin.setAlwaysOnTop(true, 'screen-saver')
  hudWin.moveTop()
}

let hudSig = ''
function syncHud() {
  if (!hudWin || hudWin.isDestroyed()) return
  // permission cards must always be reachable: grow the HUD, make it clickable, and keep it visible
  const hs = assistant.settings()
  const hKey = `${hs.hudCorner}:${hs.hudSize}:${hs.hudX}:${hs.hudY}`
  if (pendingPerms.size > 0) {
    const sig = 'perm' + pendingPerms.size + hKey
    if (sig !== hudSig) {
      hudSig = sig
      hudWin.setBounds(hudBounds(hs.hudCorner, 200 * pendingPerms.size))
      hudWin.setIgnoreMouseEvents(false)
      hudWin.setFocusable(true)
    }
    if (!hudWin.isVisible()) hudWin.showInactive()
    raiseHud()
    return
  }
  // normal mode: only touch the window when something changed (every style change risks losing TOPMOST)
  const sig = 'idle' + hKey
  if (sig !== hudSig) {
    hudSig = sig
    hudWin.setBounds(hudBounds(hs.hudCorner))
    hudWin.setFocusable(false)
    hudWin.setIgnoreMouseEvents(true, { forward: true })
  }
  // the HUD would sit on top of the main window while the user is looking at it: hide it only then — i.e. when the main
  // window is the focused one and the two rectangles intersect (a main window hidden behind other apps must not hide the HUD)
  let overlaps = false
  if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized() && mainWin.isFocused()) {
    const a = mainWin.getBounds()
    const b = hudWin.getBounds()
    overlaps = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
  }
  if (overlaps) {
    hudHiddenForOverlap = true
    if (hudWin.isVisible()) hudWin.hide()
  } else {
    hudHiddenForOverlap = false
    if (!hudWin.isVisible()) hudWin.showInactive()
    raiseHud()
  }
}

let hudHiddenForOverlap = false
let hudRaiseTimer: NodeJS.Timeout | null = null
const pendingPerms = new Set<string>()

function hudBounds(corner: Settings['hudCorner'], extra = 0) {
  const wa = screen.getPrimaryDisplay().workArea
  const s = assistant.settings()
  const size = Math.min(260, Math.max(80, s.hudSize || 150))
  const w = Math.max(520, Math.round(size * 2.4) + 180) // orb glow + the letter-spaced state label must fit, or the label is clipped
  const h = Math.min(wa.height - 40, Math.max(260, Math.round(size * 1.8)) + extra)
  const m = 14
  if (corner === 'custom') {
    const maxX = Math.max(0, wa.width - w)
    const maxY = Math.max(0, wa.height - h)
    const x = wa.x + Math.round((Math.min(100, Math.max(0, s.hudX ?? 100)) / 100) * maxX)
    const y = wa.y + Math.round((Math.min(100, Math.max(0, s.hudY ?? 100)) / 100) * maxY)
    return { x, y, width: w, height: h }
  }
  const x = corner.endsWith('r') ? wa.x + wa.width - w - m : wa.x + m
  const y = corner.startsWith('b') ? wa.y + wa.height - h - m : wa.y + m
  return { x, y, width: w, height: h }
}

function createHud() {
  hudWin = new BrowserWindow({
    ...hudBounds(assistant.settings().hudCorner),
    transparent: true,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: { preload: preloadPath(), backgroundThrottling: false }
  })
  hudWin.setAlwaysOnTop(true, 'screen-saver')
  hudWin.setIgnoreMouseEvents(true, { forward: true })
  hudWin.once('ready-to-show', syncHud)
  // keep it visible and on top: re-assert periodically (fullscreen apps and other topmost windows push it down), and follow
  // monitor changes (unplugged display, resolution / scaling change would leave it off-screen)
  if (hudRaiseTimer) clearInterval(hudRaiseTimer)
  hudRaiseTimer = setInterval(() => {
    if (!hudWin || hudWin.isDestroyed()) return
    if (!hudWin.isVisible() || hudWin.isMinimized()) return syncHud()
    raiseHud()
  }, 2000)
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed'] as const)
    screen.on(ev as any, () => {
      hudSig = ''
      syncHud()
    })
  hudWin.on('hide', () => setTimeout(() => { if (!hudHiddenForOverlap) syncHud() }, 400))
  hudWin.on('closed', () => {
    if (hudRaiseTimer) {
      clearInterval(hudRaiseTimer)
      hudRaiseTimer = null
    }
    hudWin = null
  })
  void hudWin.loadURL(rendererUrl('hud.html'))
}


function showMain() {
  if (!mainWin || mainWin.isDestroyed()) createMain()
  mainWin!.show()
  mainWin!.focus()
}

function registerHotkey() {
  globalShortcut.unregisterAll()
  globalShortcut.register('Control+Alt+K', () => assistant.emergencyStop())
  const key = assistant.settings().hotkey
  if (!key) return
  try {
    if (!globalShortcut.register(key, () => assistant.toggleListen())) console.warn('hotkey busy', key)
  } catch (e) {
    console.warn('bad hotkey', key, e)
  }
}

function applyAutoStart() {
  app.setLoginItemSettings({ openAtLogin: assistant.settings().autoStart, args: ['--hidden'] })
}

function buildTray() {
  tray = new Tray(iconImage().resize({ width: 16, height: 16 }))
  tray.setToolTip('Jarvis')
  const menu = () =>
    Menu.buildFromTemplate([
      { label: 'Open Jarvis', click: showMain },
      { label: 'Listen now', click: () => assistant.toggleListen() },
      {
        label: 'Wake word active',
        type: 'checkbox',
        checked: assistant.settings().wakeEnabled,
        click: (m) => applySettings({ wakeEnabled: m.checked })
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          app.quit()
        }
      }
    ])
  tray.setContextMenu(menu())
  tray.on('click', showMain)
  let lastTrayWake = assistant.settings().wakeEnabled
  assistant.settingsStore.on('change', () => {
    const curWake = assistant.settings().wakeEnabled
    if (curWake === lastTrayWake) return
    lastTrayWake = curWake
    tray?.setContextMenu(menu())
  })
}

function applySettings(patch: Partial<Settings>) {
  const before = assistant.settings()
  const next = assistant.settingsStore.set(patch)
  broadcastSettings(next)
  const reloadAsr = (patch.sttModel !== undefined && patch.sttModel !== before.sttModel) || (patch.sttLanguage !== undefined && patch.sttLanguage !== before.sttLanguage)
  if (reloadAsr || 'wakePhrases' in patch || 'wakeSensitivity' in patch || 'wakeEnabled' in patch || 'bargeInMode' in patch || 'smartTurnEnabled' in patch) {
    assistant.speech.updateConfig({ reloadAsr })
    if (!assistant.speech.ready && !assistant.speech.missing().length) assistant.speech.start()
  }
  if (patch.apiKey !== undefined && patch.apiKey !== before.apiKey) void assistant.opencode.applyAuth().then(() => assistant.opencode.listModels(true))
  if ((patch.permissionMode && patch.permissionMode !== before.permissionMode) || (patch.cwd !== undefined && patch.cwd !== before.cwd) || (patch.customProvider && JSON.stringify(patch.customProvider) !== JSON.stringify(before.customProvider)) || (patch.connectors && JSON.stringify(patch.connectors) !== JSON.stringify(before.connectors)))
    void assistant.opencode.restart()
  if (patch.autoUpdate) updater.setMode(patch.autoUpdate)
  if (patch.hotkey !== undefined) registerHotkey()
  if (patch.autoStart !== undefined) applyAutoStart()
  if (patch.hudCorner || patch.hudSize !== undefined || patch.hudX !== undefined || patch.hudY !== undefined) {
    hudSig = ''
    syncHud()
  }
  if (patch.cloneIdleMinutes !== undefined) assistant.f5.idleMinutes = patch.cloneIdleMinutes
  if (patch.vramGuard !== undefined) assistant.syncVramGuard()
  if (patch.voiceRu || patch.voiceEn || patch.voiceEnabled !== undefined) assistant.prewarmVoices()
  assistant.emitStatus()
  return next
}

function assertMainSender(e: Electron.IpcMainInvokeEvent) {
  if (!mainWin || mainWin.isDestroyed() || e.sender !== mainWin.webContents) {
    throw new Error('Unauthorized IPC sender')
  }
}

function isAllowedOpenPath(raw: string): boolean {
  const target = resolve(String(raw)).toLowerCase()
  const roots = [exeDir, dataDir(), configDir(), logDir()].map((r) => resolve(r).toLowerCase())
  return roots.some((root) => target === root || target.startsWith(root.endsWith('\\') ? root : root + '\\'))
}

function wireIpc() {
  ipcMain.handle(IPC.settingsGet, (e) => {
    const s = assistant.settings()
    return mainWin && !mainWin.isDestroyed() && e.sender === mainWin.webContents ? s : sanitizeSettingsForHelper(s)
  })
  ipcMain.handle(IPC.settingsSet, (e, patch: Partial<Settings>) => {
    assertMainSender(e)
    return applySettings(patch)
  })
  ipcMain.handle(IPC.statusGet, () => assistant.status())
  ipcMain.handle(IPC.chatHistory, () => assistant.opencode.history())
  ipcMain.handle(IPC.sendText, (_e, text: string) => assistant.handleCommand(text, 'text'))
  ipcMain.handle(IPC.abort, () => assistant.abortTask())
  ipcMain.handle(IPC.threads, () => assistant.threads.state())
  ipcMain.handle(IPC.threadNew, () => assistant.opencode.newThread())
  ipcMain.handle(IPC.threadSwitch, (_e, id: string) => assistant.opencode.switchThread(id))
  ipcMain.handle(IPC.threadDelete, (_e, id: string) => assistant.opencode.deleteThread(id))
  ipcMain.handle(IPC.threadRename, (_e, id: string, title: string) => assistant.threads.rename(id, title))
  ipcMain.handle(IPC.models, (_e, fetchAll: boolean) => assistant.opencode.listModels(fetchAll))
  ipcMain.handle(IPC.permissionReply, (_e, id: string, answer: any) => {
    pendingPerms.delete(id)
    toUi(IPC.permissionClose, id) // answered here → close the mirrored card in the other window too
    syncHud()
    return assistant.replyPermission(id, answer)
  })
  ipcMain.handle(IPC.toggleListen, () => assistant.toggleListen())

  ipcMain.handle(IPC.modelAssets, () => listAssets(dataDir()))
  ipcMain.handle(IPC.modelDownload, (_e, ids: string[], opts?: { allowPythonInstall?: boolean }) => installAssets(ids, 1, opts))
  ipcMain.handle(IPC.pythonCheck, (_e, force?: boolean) => refreshPythonStatus(Boolean(force) || pythonStatus?.status !== 'ok'))
  let storageBytesCache: { value: number; at: number } | null = null
  let storageBytesInflight: Promise<number> | null = null
  const STORAGE_CACHE_TTL_MS = 60_000
  const getUsedBytes = async (force = false): Promise<number> => {
    if (!force && storageBytesCache && Date.now() - storageBytesCache.at < STORAGE_CACHE_TTL_MS) {
      return storageBytesCache.value
    }
    if (storageBytesInflight) return storageBytesInflight
    storageBytesInflight = measureAppFolderBytesAsync(app.isPackaged ? exeDir : '', dataDir(), configDir())
      .then((value) => {
        storageBytesCache = { value, at: Date.now() }
        return value
      })
      .finally(() => {
        storageBytesInflight = null
      })
    return storageBytesInflight
  }
  invalidateStorageCache = () => {
    storageBytesCache = null
  }

  ipcMain.handle(IPC.storageInfo, async (): Promise<StorageInfo> => ({
    appDir: exeDir,
    dataDir: dataDir(),
    configDir: configDir(),
    mode: activeStorage.mode,
    usedBytes: await getUsedBytes(),
    freeBytes: getDriveFreeBytes(exeDir),
    defaultAppData,
    isPackaged: app.isPackaged
  }))
  ipcMain.handle(IPC.storagePick, async (): Promise<StoragePickResult> => {
    const res = await dialog.showOpenDialog(mainWin && !mainWin.isDestroyed() ? mainWin : (undefined as any), {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: dirname(exeDir)
    })
    if (res.canceled || !res.filePaths.length) return { canceled: true }
    const targetDir = normalizeTargetAppDir(res.filePaths[0])
    const usedBytes = await getUsedBytes()
    const freeBytes = getDriveFreeBytes(targetDir)
    const check = validateAppMoveTarget(exeDir, dataDir(), targetDir, usedBytes, freeBytes, configDir())
    return {
      canceled: false,
      targetDir,
      freeBytes,
      error: check.ok ? undefined : check.error
    }
  })
  let movingStorage = false
  ipcMain.handle(IPC.storageMove, async (e, rawTargetDir: string) => {
    assertMainSender(e)
    if (!app.isPackaged) throw new Error('PACKAGED_ONLY')
    if (movingStorage) throw new Error('MOVE_IN_PROGRESS')
    movingStorage = true
    invalidateStorageCache()
    const oldDataDir = dataDir()
    const newAppDir = normalizeTargetAppDir(String(rawTargetDir))
    try {
      await assistant.dispose()
      const result = await migrateAppFolder({
        appDir: exeDir,
        oldDataDir,
        newAppDir,
        configDir: configDir(),
        onProgress: (p) => toMain(IPC.storageProgress, p)
      })
      spawnPostQuitAppMoveFinish({
        pid: process.pid,
        oldAppDir: exeDir,
        oldDataDir,
        newAppDir: result.newAppDir,
        defaultAppData
      })
      setTimeout(() => app.quit(), 250)
      return result
    } catch (e) {
      movingStorage = false
      try {
        await assistant.init()
      } catch (reinitErr) {
        console.error('[storage] failed to re-initialize assistant after move failure:', reinitErr)
      }
      throw e
    }
  })

  ipcMain.handle(IPC.routines, () => assistant.routines.list())
  ipcMain.handle(IPC.routinesSave, (_e, r) => assistant.routines.save1(r))
  ipcMain.handle(IPC.routinesDelete, (_e, id: string) => assistant.routines.delete(id))
  ipcMain.handle(IPC.routinesRun, (_e, id: string) => {
    const r = assistant.routines.get(id)
    return r ? assistant.runRoutine(r) : 'not found'
  })
  ipcMain.handle(IPC.memory, () => assistant.memory.list())
  ipcMain.handle(IPC.memoryAdd, (_e, text: string) => assistant.memory.add(text, [], false))
  ipcMain.handle(IPC.memoryDelete, (_e, id: string) => assistant.memory.delete(id))
  ipcMain.handle(IPC.memoryPin, (_e, id: string, pinned: boolean) => assistant.memory.pin(id, pinned))

  ipcMain.handle(IPC.openPath, (e, p: string) => {
    assertMainSender(e)
    if (!isAllowedOpenPath(p)) throw new Error('Path not allowed')
    return shell.openPath(resolve(String(p)))
  })
  ipcMain.handle(IPC.appOpenLogs, () => shell.openPath(logDir()))
  // only ever opens plain https links (key pages) in the user's browser
  ipcMain.handle(IPC.appOpenUrl, (_e, url: string) => (/^https:\/\//.test(String(url)) ? shell.openExternal(url) : undefined))
  ipcMain.handle(IPC.updateState, () => updater.state)
  ipcMain.handle(IPC.updateClose, () => updateWin?.close())
  ipcMain.handle(IPC.updateCheck, () => updater.check(false))
  ipcMain.handle(IPC.updateDownload, () => updater.download())
  ipcMain.handle(IPC.updateInstall, () => updater.install())
  ipcMain.handle(IPC.agentWake, () => assistant.opencode.wake())
  ipcMain.handle(IPC.connectorsStatus, () => assistant.opencode.mcpStatus())
  ipcMain.handle(IPC.connectorsAuth, (_e, id: string) => assistant.opencode.mcpAuthenticate(String(id)))
  ipcMain.handle(IPC.connectorsReconnect, async (_e, id: string) => {
    await assistant.opencode.mcpReconnect(String(id))
    return assistant.opencode.mcpStatus()
  })
  ipcMain.handle(IPC.providersList, async () => {
    await assistant.opencode.wake()
    return assistant.opencode.providers()
  })
  ipcMain.handle(IPC.providersConnect, async (e, id: string, key: string) => {
    assertMainSender(e)
    await assistant.opencode.connectProvider(id, key)
    return true
  })
  ipcMain.handle(IPC.providersDisconnect, async (e, id: string) => {
    assertMainSender(e)
    await assistant.opencode.disconnectProvider(id)
    return true
  })
  ipcMain.handle(IPC.appInfo, () => {
    const st = assistant.status()
    const mem = process.memoryUsage()
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
      platform: `${process.platform} ${process.arch}`,
      dataDir: dataDir(),
      configDir: configDir(),
      logDir: logDir(),
      status: st,
      model: assistant.settings().model,
      assets: listAssets(dataDir()).filter((a) => a.installed).map((a) => a.id),
      cloneAvailable: assistant.f5.available(),
      asrLoaded: assistant.speech.asrLoaded,
      mainRssMB: Math.round(mem.rss / 1048576)
    }
  })
  ipcMain.handle(IPC.voiceExtra, () => {
    const out: { id: string; name: string; lang: 'ru' | 'en' | 'both' }[] = []
    if (assistant.f5.available()) out.push({ id: 'f5:jarvis', name: 'Джарвис — F5-TTS v2 (локальный, RU + EN)', lang: 'both' })
    return out
  })
  ipcMain.handle(IPC.voicePreview, async (_e, text: string, voice: string) => {
    const lang = /[а-яё]/i.test(text) ? 'ru' : 'en'
    const wav = await assistant.tts.synth(text, voice, assistant.settings().voiceSpeed, lang)
    hudWin?.webContents.send(IPC.ttsPlay, { id: 'preview-' + Date.now(), wav, fx: assistant.settings().voiceFx, volume: assistant.settings().voiceVolume })
  })
  ipcMain.handle(IPC.voiceReload, () => assistant.reloadLocalVoice('ui'))
  let ocrLangsCache: string | null = null
  ipcMain.handle(IPC.ocrLangs, async () => {
    if (ocrLangsCache) return ocrLangsCache
    try {
      const res = await assistant.win.call<string>('ocr_langs')
      if (res) ocrLangsCache = res
      return res || ''
    } catch {
      return ''
    }
  })

  ipcMain.on(IPC.window, (e, action: string) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return
    if (action === 'minimize') w.minimize()
    else if (action === 'maximize') (w.isMaximized() ? w.unmaximize() : w.maximize())
    else if (action === 'close') w.close()
    else if (action === 'showMain') showMain()
    else if (action === 'hud-interactive') hudWin?.setIgnoreMouseEvents(false)
    else if (action === 'hud-passthrough') {
      if (pendingPerms.size === 0) hudWin?.setIgnoreMouseEvents(true, { forward: true })
    }
  })

  // audio host → speech engine
  ipcMain.on(IPC.micLog, (_e, msg: string) => console.log('[mic]', msg))
  ipcMain.on(IPC.audioChunk, (_e, buf: ArrayBuffer) => assistant.speech.feed(buf))
  const toVisibleMain = (ch: string, level: number) => {
    if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible()) mainWin.webContents.send(ch, level)
  }
  ipcMain.on(IPC.micLevel, (_e, level: number) => toVisibleMain(IPC.micLevel, level))
  ipcMain.on(IPC.ttsLevel, (_e, level: number) => toVisibleMain(IPC.ttsLevel, level))
  ipcMain.on(IPC.ttsEnded, (_e, id: string) => assistant.onPlayEnded(id))
}

// ---- Python compatibility check (never silently update/download Python without user consent) ----
let invalidateStorageCache = () => {}
let pythonStatus: PythonStatus | null = null
let pythonInflight: Promise<PythonStatus> | null = null
function refreshPythonStatus(force = false): Promise<PythonStatus> {
  if (!force && pythonStatus) return Promise.resolve(pythonStatus)
  if (pythonInflight) return pythonInflight
  pythonInflight = detectPythonAsync(dataDir(), {
    includeDev: !app.isPackaged,
    devVoiceDir: join(app.getAppPath(), 'voice')
  })
    .then((st) => {
      pythonStatus = st
      toMain(IPC.pythonChanged, st)
      return st
    })
    .finally(() => {
      pythonInflight = null
    })
  return pythonInflight
}

// ---- dependency installer: one queue, so the launch-time auto install and the Setup button never race ----
let installChain: Promise<unknown> = Promise.resolve()
function installAssets(ids: string[], tries = 1, opts?: { allowPythonInstall?: boolean }) {
  const run = async () => {
    for (const id of ids) {
      if (listAssets(dataDir()).find((a) => a.id === id)?.installed) {
        toMain(IPC.modelProgress, { id, phase: 'skipped', received: 1, total: 1 } satisfies SetupProgress)
        continue
      }
      let f5Opts: { pythonPath?: string; allowPythonInstall?: boolean } | undefined
      if (id === 'f5-jarvis-voice') {
        const py = pythonStatus ?? (await refreshPythonStatus(false))
        if (py.status !== 'ok' && !opts?.allowPythonInstall) {
          toMain(IPC.pythonChanged, py)
          continue
        }
        f5Opts = {
          pythonPath: py.status === 'ok' ? py.compatible?.path : undefined,
          allowPythonInstall: Boolean(opts?.allowPythonInstall)
        }
      }
      const maxTries = id === 'f5-jarvis-voice' ? Math.min(tries, 2) : tries
      let installedOk = false
      for (let n = 1; n <= maxTries; n++) {
        try {
          await installAsset(dataDir(), id, (p: SetupProgress) => toMain(IPC.modelProgress, p), f5Opts)
          installedOk = true
          break
        } catch (e) {
          console.error(`download failed (${n}/${maxTries})`, id, e)
          if (n < maxTries) await new Promise((r) => setTimeout(r, 3000 * n))
        }
      }
      if (installedOk) {
        invalidateStorageCache()
        if (!assistant.speech.ready && !assistant.speech.missing().length) assistant.speech.start()
        if (id === 'smart-turn-v3') assistant.speech.updateConfig({ reloadAsr: false })
        if (id === 'f5-jarvis-voice') {
          await refreshPythonStatus(true)
          const updated = assistant.activateCloneIfOffered()
          if (updated) broadcastSettings(updated)
        }
        if (id === 'ru_RU-jarvis-medium' || id === 'jarvis-high' || id === 'piper-runtime' || id === 'f5-jarvis-voice') {
          assistant.prewarmVoices()
        }
        assistant.emitStatus()
        toMain(IPC.assetsChanged, listAssets(dataDir()))
      }
    }
    assistant.prewarmVoices()
    if (!assistant.speech.ready && !assistant.speech.missing().length) assistant.speech.start()
    assistant.emitStatus()
    const list = listAssets(dataDir())
    toMain(IPC.assetsChanged, list)
    return list
  }
  const p = installChain.then(run, run)
  installChain = p.catch(() => {})
  return p
}

/** Downloads every required model the app is missing, without waiting for the user; retries later while offline. */
async function autoInstall() {
  const py = await refreshPythonStatus(false)
  const missingAll = () => listAssets(dataDir()).filter((a) => a.required && !a.installed).map((a) => a.id)
  const immediate = missingAll().filter((id) => id !== 'f5-jarvis-voice' || py.status === 'ok')
  if (!immediate.length) return
  console.log('[setup] auto-installing', immediate.join(', '))
  await installAssets(immediate, 3)
  const retryable = missingAll().filter((id) => id !== 'f5-jarvis-voice' || pythonStatus?.status === 'ok')
  if (retryable.length) setTimeout(() => void autoInstall(), 5 * 60_000)
}

function wireAssistantEvents() {
  assistant.on('status', (s) => broadcast(IPC.status, s))
  assistant.on('chat', (item) => toMain(IPC.chat, item))
  assistant.on('permission', (r) => {
    pendingPerms.add(r.id)
    toUi(IPC.permission, r)
    syncHud()
  })
  assistant.routines.on('change', () => toMain(IPC.routinesChanged))
  assistant.threads.on('change', () => toMain(IPC.threadsChanged, assistant.threads.state()))
  assistant.on('chatReset', () => toMain(IPC.chatReset))
  assistant.memory.on('change', () => toMain(IPC.memoryChanged))
  assistant.on('permissionClose', (id) => {
    pendingPerms.delete(id)
    toUi(IPC.permissionClose, id)
    syncHud()
  })
  assistant.on('subtitle', (t: string) => toUi(IPC.subtitle, t))
  assistant.on('partial', (t: string) => toUi(IPC.transcript, t))
  // the HUD window also hosts the microphone and speech playback (one renderer process less)
  assistant.on('play', (req) => hudWin?.webContents.send(IPC.ttsPlay, req))
  assistant.on('stopPlayback', (id?: string) => hudWin?.webContents.send(IPC.ttsStop, id))
  assistant.on('duckPlayback', (gain: number) => hudWin?.webContents.send(IPC.ttsDuck, gain))
  assistant.on('pausePlayback', () => hudWin?.webContents.send(IPC.ttsPause))
  assistant.on('resumePlayback', (id: string) => hudWin?.webContents.send(IPC.ttsResume, id))
  assistant.on('wake', () => hudWin?.webContents.send(IPC.audioEarcon, 'wake'))
  assistant.on('earcon', (kind: string) => hudWin?.webContents.send(IPC.audioEarcon, kind))
}

let disposedOnQuit = false
app.on('second-instance', showMain)
app.on('before-quit', (e) => {
  if (disposedOnQuit || !assistant) return
  e.preventDefault()
  disposedOnQuit = true
  if (hudRaiseTimer) {
    clearInterval(hudRaiseTimer)
    hudRaiseTimer = null
  }
  void assistant
    .dispose()
    .catch((err) => console.warn('[quit] dispose failed:', err))
    .finally(() => app.quit())
})
app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => {})

app.whenReady().then(async () => {
  const allowedPerms = ['media', 'audioCapture', 'clipboard-sanitized-write']
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allowedPerms.includes(permission)))
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowedPerms.includes(permission))
  assistant = new Assistant()
  wireIpc()
  wireAssistantEvents()
  createMain()
  createHud()
  buildTray()
  registerHotkey()
  applyAutoStart()
  await assistant.init()
  void autoInstall()
  updater.init(assistant.settings().autoUpdate)
  updater.on('state', (st) => broadcast(IPC.updateChanged, st))
})
