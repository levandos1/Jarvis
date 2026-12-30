import { IPC, type JarvisApi } from '@shared/types'

declare global {
  interface Window {
    jarvis: JarvisApi
  }
}

export const api: JarvisApi = window.jarvis ?? {
  // Browser preview fallback (design mode without Electron)
  invoke: async () => undefined,
  send: () => {},
  on: () => () => {}
}

export { IPC }

/** Shared mutable audio levels (read inside requestAnimationFrame, no React re-renders). */
export const levels = { mic: 0, tts: 0 }
