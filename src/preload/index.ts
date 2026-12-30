import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type JarvisApi } from '../shared/types'

const INVOKE_CHANNELS = new Set<string>([
  IPC.settingsGet,
  IPC.settingsSet,
  IPC.statusGet,
  IPC.chatHistory,
  IPC.sendText,
  IPC.abort,
  IPC.threads,
  IPC.threadNew,
  IPC.threadSwitch,
  IPC.threadDelete,
  IPC.threadRename,
  IPC.models,
  IPC.permissionReply,
  IPC.toggleListen,
  IPC.modelAssets,
  IPC.modelDownload,
  IPC.pythonCheck,
  IPC.storageInfo,
  IPC.storagePick,
  IPC.storageMove,
  IPC.routines,
  IPC.routinesSave,
  IPC.routinesDelete,
  IPC.routinesRun,
  IPC.memory,
  IPC.memoryAdd,
  IPC.memoryDelete,
  IPC.memoryPin,
  IPC.openPath,
  IPC.appOpenLogs,
  IPC.appOpenUrl,
  IPC.appInfo,
  IPC.updateState,
  IPC.updateClose,
  IPC.updateCheck,
  IPC.updateDownload,
  IPC.updateInstall,
  IPC.agentWake,
  IPC.connectorsStatus,
  IPC.connectorsAuth,
  IPC.connectorsReconnect,
  IPC.providersList,
  IPC.providersConnect,
  IPC.providersDisconnect,
  IPC.voiceExtra,
  IPC.voicePreview,
  IPC.voiceReload,
  IPC.ocrLangs
])

const SEND_CHANNELS = new Set<string>([
  IPC.window,
  IPC.micLog,
  IPC.audioChunk,
  IPC.micLevel,
  IPC.ttsLevel,
  IPC.ttsEnded
])

const ON_CHANNELS = new Set<string>([
  IPC.settingsChanged,
  IPC.status,
  IPC.chat,
  IPC.chatReset,
  IPC.threadsChanged,
  IPC.modelProgress,
  IPC.assetsChanged,
  IPC.pythonChanged,
  IPC.storageProgress,
  IPC.updateChanged,
  IPC.permission,
  IPC.permissionClose,
  IPC.micLevel,
  IPC.ttsLevel,
  IPC.ttsPlay,
  IPC.ttsStop,
  IPC.ttsDuck,
  IPC.ttsPause,
  IPC.ttsResume,
  IPC.transcript,
  IPC.routinesChanged,
  IPC.memoryChanged,
  IPC.highlight,
  IPC.highlightClear,
  IPC.overlayControl,
  IPC.subtitle,
  IPC.audioEarcon
])

const api: JarvisApi = {
  invoke: (channel: string, ...args: unknown[]) => {
    if (!INVOKE_CHANNELS.has(channel)) return Promise.reject(new Error(`Blocked IPC invoke channel: ${channel}`))
    return ipcRenderer.invoke(channel, ...args)
  },
  send: (channel: string, ...args: unknown[]) => {
    if (!SEND_CHANNELS.has(channel)) return
    ipcRenderer.send(channel, ...args)
  },
  on: (channel: string, cb: (...args: any[]) => void) => {
    if (!ON_CHANNELS.has(channel)) return () => {}
    const listener = (_e: unknown, ...a: unknown[]) => cb(...a)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }
}

contextBridge.exposeInMainWorld('jarvis', api)

export type { JarvisApi }
