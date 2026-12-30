import { Brain, Minus, MessageSquare, Settings as Cog, Square, X, Zap } from 'lucide-react'
import { api, IPC } from '../api'
import { Page, useApp, useT } from '../store'

export function TitleBar() {
  const { t } = useT()
  return (
    <div className="titlebar">
      <div className="brand">
        <span className="brand-glyph" aria-hidden="true" />
        <span className="brand-name">J A R V I S</span>
      </div>
      <div className="winbtns">
        <button title={t('ui.minimize')} aria-label={t('ui.minimize')} onClick={() => api.send(IPC.window, 'minimize')}>
          <Minus size={14} strokeWidth={1.75} />
        </button>
        <button title={t('ui.maximize')} aria-label={t('ui.maximize')} onClick={() => api.send(IPC.window, 'maximize')}>
          <Square size={11} strokeWidth={1.75} />
        </button>
        <button className="close" title={t('ui.close')} aria-label={t('ui.close')} onClick={() => api.send(IPC.window, 'close')}>
          <X size={14} strokeWidth={1.75} />
        </button>
      </div>
    </div>
  )
}

function NavBtn({
  id,
  icon: Icon,
  label,
  count,
  active,
  onSelect
}: {
  id: Page
  icon: typeof Brain
  label: string
  count?: number
  active: boolean
  onSelect: (id: Page) => void
}) {
  return (
    <button className={'navbtn' + (active ? ' active' : '')} onClick={() => onSelect(id)}>
      <span className="nav-mark" aria-hidden="true">
        {active ? '▸' : '·'}
      </span>
      <Icon size={15} strokeWidth={1.75} />
      <span className="nav-label">{label}</span>
      {count !== undefined && <span className="nav-count">{count}</span>}
    </button>
  )
}

export function Rail() {
  const page = useApp((s) => s.page)
  const setPage = useApp((s) => s.setPage)
  const routines = useApp((s) => s.routines)
  const memory = useApp((s) => s.memory)
  const threads = useApp((s) => s.threads)
  const { t } = useT()

  const items: { id: Page; icon: typeof Brain; label: string; count?: number }[] = [
    { id: 'assistant', icon: MessageSquare, label: t('nav.assistant'), count: threads.threads.length || undefined },
    { id: 'routines', icon: Zap, label: t('nav.routines'), count: routines.length || undefined },
    { id: 'memory', icon: Brain, label: t('nav.memory'), count: memory.length || undefined }
  ]

  return (
    <nav className="rail" aria-label="Primary">
      <div className="rail-group">
        <div className="rail-head">{t('rail.modules')}</div>
        {items.map((it) => (
          <NavBtn key={it.id} id={it.id} icon={it.icon} label={it.label} count={it.count} active={page === it.id} onSelect={setPage} />
        ))}
      </div>

      <div className="spacer" />

      <div className="rail-group" style={{ marginBottom: 0 }}>
        <div className="rail-head">{t('rail.system')}</div>
        <NavBtn id="settings" icon={Cog} label={t('nav.settings')} active={page === 'settings'} onSelect={setPage} />
      </div>
    </nav>
  )
}
