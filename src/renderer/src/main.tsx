import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, Loader2 } from 'lucide-react'
import './styles.css'
import { bootstrap, useApp, useT } from './store'
import { TitleBar, Rail } from './components/Shell'
import { SetupModal } from './components/Overlays'
import { AssistantPage } from './pages/Assistant'
import { RoutinesPage } from './pages/Routines'
import { MemoryPage } from './pages/Memory'
import { SettingsPage } from './pages/Settings'
import { applyTheme } from './theme'

function App() {
  const ready = useApp((s) => s.ready)
  const page = useApp((s) => s.page)
  const settings = useApp((s) => s.settings)
  const status = useApp((s) => s.status)
  const setupOpen = useApp((s) => s.setupOpen)
  const { t } = useT()

  useEffect(() => {
    void bootstrap({ chat: true })
  }, [])
  useEffect(() => applyTheme(settings.accent, settings.theme), [settings.accent, settings.theme])

  if (!ready) return null
  const pages = { assistant: <AssistantPage />, routines: <RoutinesPage />, memory: <MemoryPage />, settings: <SettingsPage /> }
  return (
    <div className="app">
      <TitleBar />
      <div className="body">
        <Rail />
        <main className="content">
          {status.speech === 'missing-models' && !setupOpen && page === 'assistant' && <ModelsBanner />}
          <AnimatePresence mode="wait">
            <motion.div key={page} style={{ height: status.speech === 'missing-models' && page === 'assistant' ? 'calc(100% - 52px)' : '100%' }} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22 }}>
              {pages[page]}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
      <AnimatePresence>{setupOpen && <SetupModal />}</AnimatePresence>
    </div>
  )
}

/** First-run speech models: shows the background download as progress (or a retry after a failure) instead of "missing". */
function ModelsBanner() {
  const { t } = useT()
  const assets = useApp((s) => s.assets)
  const progress = useApp((s) => s.progress)
  const download = useApp((s) => s.downloadAssets)
  const needed = assets.filter((a) => a.required && !a.installed)
  const isActive = (p?: { phase: string }) => p && (p.phase === 'downloading' || p.phase === 'extracting' || p.phase === 'installing')
  const active = needed.filter((a) => isActive(progress[a.id]))
  const failed = needed.filter((a) => progress[a.id]?.phase === 'error')
  if (active.length) {
    const totalMB = needed.reduce((n, a) => n + a.sizeMB, 0) || 1
    const doneMB = needed.reduce((n, a) => {
      const p = progress[a.id]
      return n + (p?.phase === 'done' || p?.phase === 'skipped' ? a.sizeMB : p && p.total ? (a.sizeMB * Math.min(p.received, p.total)) / p.total : 0)
    }, 0)
    const pct = Math.min(99, Math.round((doneMB / totalMB) * 100))
    const cur = progress[active[0].id]
    return (
      <motion.div
        className="banner is-downloading"
        initial={{ opacity: 0, y: -6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
      >
        <Loader2 size={14} className="spin" />
        <span>
          {t('banner.downloading')}
          {cur?.detail ? ` · ${cur.detail}` : ''}
        </span>
        <span className="banner-meta">{pct}%</span>
        <div className={'bar active' + (pct === 0 ? ' indeterminate' : '')}>
          <i style={{ width: `${Math.max(pct, pct === 0 ? 38 : 2)}%` }} />
        </div>
      </motion.div>
    )
  }
  if (failed.length)
    return (
      <div className="banner">
        <AlertTriangle size={14} /> {t('banner.failed')}{' '}
        <button className="btn sm" style={{ marginLeft: 10 }} onClick={() => void download(needed.map((a) => a.id))}>
          {t('setup.retry')}
        </button>
      </div>
    )
  return (
    <div className="banner">
      <AlertTriangle size={14} /> {t('banner.missing')}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
