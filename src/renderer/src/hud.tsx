import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { AnimatePresence, motion } from 'framer-motion'
import './styles.css'
import { Orb } from './components/Orb'
import { PermissionStack } from './components/Overlays'
import { api, IPC } from './api'
import { bootstrap, useApp, useT } from './store'
import { applyTheme } from './theme'
// microphone capture + speech playback live in this always-present window
void import('./audio')

function Hud() {
  const ready = useApp((s) => s.ready)
  const status = useApp((s) => s.status)
  const settings = useApp((s) => s.settings)
  const subtitle = useApp((s) => s.subtitle)
  const partial = useApp((s) => s.partial)
  const { t } = useT()
  useEffect(() => void bootstrap(), [])
  useEffect(() => applyTheme(settings.accent, settings.theme), [settings.accent, settings.theme])
  if (!ready) return null

  const active = status.state !== 'idle'
  const live = status.state === 'listening' || status.state === 'wake' ? partial : ''
  const act = status.state === 'thinking' && status.activity ? '⚙ ' + status.activity : ''
  const text = settings.showSubtitles ? subtitle || live || act : ''
  const showOrb = settings.hudMode !== 'active' || active || !!text
  const right = settings.hudCorner === 'custom' ? settings.hudX >= 50 : settings.hudCorner.endsWith('r')
  const bottom = settings.hudCorner === 'custom' ? settings.hudY >= 50 : settings.hudCorner.startsWith('b')
  const orbSize = Math.min(260, Math.max(80, settings.hudSize || 150))
  return (
    <div className="hud-root" style={{ alignItems: right ? 'flex-end' : 'flex-start', justifyContent: bottom ? 'flex-end' : 'flex-start', flexDirection: bottom ? 'column' : 'column-reverse' }}>
      <PermissionStack inline />
      <AnimatePresence mode="wait">
        {text && (
          <motion.div key={subtitle ? 'sub' : 'live'} className={'hud-sub' + (subtitle ? '' : ' live')} initial={{ opacity: 0, y: 10, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.2 }}>
            {text}
          </motion.div>
        )}
      </AnimatePresence>
      <div style={{ display: 'flex', alignItems: 'center', flexDirection: right ? 'row' : 'row-reverse' }}>
        <AnimatePresence>
          {active && (
            <motion.div className="hud-state" initial={{ opacity: 0, x: right ? 10 : -10 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }} style={{ marginRight: right ? 14 : 0, marginLeft: right ? 0 : 14 }}>
              {t('state.' + status.state)}
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence>
          {showOrb && (
            <motion.div
              className="hud-orb"
              initial={{ scale: 0.4, opacity: 0 }}
              animate={{ scale: active ? 1 : 0.62, opacity: active ? 1 : 0.92 }}
              exit={{ scale: 0.4, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 220, damping: 22 }}
              style={{ transformOrigin: `${bottom ? 'bottom' : 'top'} ${right ? 'right' : 'left'}` }}
              onMouseEnter={() => api.send(IPC.window, 'hud-interactive')}
              onMouseLeave={() => api.send(IPC.window, 'hud-passthrough')}
              onClick={() => api.send(IPC.window, 'showMain')}
            >
              <Orb state={status.state} size={orbSize} accent={settings.accent} variant={settings.orbStyle} compact />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Hud />)
