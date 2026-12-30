import { useState } from 'react'
import { Brain, Minus, MessageSquare, Pencil, Plus, Search, Settings as Cog, Square, Trash2, X, Zap } from 'lucide-react'
import { api, IPC } from '../api'
import { Page, useApp, useT } from '../store'

function relTimeShort(ts: number, locale: string) {
  const m = Math.round((Date.now() - ts) / 60000)
  if (m < 1) return locale === 'ru' ? 'сейчас' : 'now'
  if (m < 60) return locale === 'ru' ? `${m} мин` : `${m}m`
  const h = Math.round(m / 60)
  if (h < 24) return locale === 'ru' ? `${h} ч` : `${h}h`
  return new Date(ts).toLocaleDateString(locale === 'ru' ? 'ru-RU' : 'en-GB', { day: 'numeric', month: 'short' })
}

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
  const { t, locale } = useT()
  const [chatsOpen, setChatsOpen] = useState(true)
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState('')
  const [draft, setDraft] = useState('')

  const q = query.trim().toLowerCase()
  const visibleThreads = q
    ? threads.threads.filter((th) => (th.title || t('threads.newTitle')).toLowerCase().includes(q))
    : threads.threads

  const openThread = (id: string) => {
    setPage('assistant')
    void api.invoke(IPC.threadSwitch, id)
  }

  const createThread = () => {
    setPage('assistant')
    void api.invoke(IPC.threadNew)
  }

  const otherItems: { id: Page; icon: typeof Brain; label: string; count?: number }[] = [
    { id: 'routines', icon: Zap, label: t('nav.routines'), count: routines.length || undefined },
    { id: 'memory', icon: Brain, label: t('nav.memory'), count: memory.length || undefined }
  ]

  return (
    <nav className="rail" aria-label="Primary">
      <div className="rail-group rail-modules">
        <div className="rail-head">{t('rail.modules')}</div>
        <button
          className={'navbtn' + (page === 'assistant' ? ' active' : '')}
          onClick={() => {
            if (page === 'assistant') setChatsOpen((v) => !v)
            else setPage('assistant')
          }}
        >
          <span
            className="nav-mark nav-caret"
            title={chatsOpen ? t('threads.collapse') : t('threads.expand')}
            onClick={(e) => {
              e.stopPropagation()
              setChatsOpen((v) => !v)
            }}
          >
            {chatsOpen ? '▾' : '▸'}
          </span>
          <MessageSquare size={15} strokeWidth={1.75} />
          <span className="nav-label">{t('nav.assistant')}</span>
          {threads.threads.length > 0 && <span className="nav-count">{threads.threads.length}</span>}
        </button>

        {chatsOpen && (
          <div className="rail-threads">
            <div className="rail-thread-tools">
              {threads.threads.length > 6 ? (
                <div className="rail-thread-search">
                  <Search size={12} />
                  <input
                    value={query}
                    placeholder={t('threads.search')}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {query && (
                    <button className="rail-icon" aria-label="clear" onClick={() => setQuery('')}>
                      <X size={11} />
                    </button>
                  )}
                </div>
              ) : (
                <span className="rail-thread-label">{t('threads.history')}</span>
              )}
              <button className="rail-icon" title={t('threads.new')} aria-label={t('threads.new')} onClick={createThread}>
                <Plus size={13} />
              </button>
            </div>
            <div className="rail-thread-list">
              {visibleThreads.length === 0 && <div className="rail-thread-empty">{t('threads.empty')}</div>}
              {visibleThreads.map((th) => {
                const active = th.id === threads.currentId
                const label = th.title || t('threads.newTitle')
                return (
                  <div
                    key={th.id}
                    className={'rail-thread' + (active ? ' active' : '')}
                    title={label}
                    onClick={() => {
                      if (editing === th.id) return
                      openThread(th.id)
                    }}
                  >
                    {editing === th.id ? (
                      <input
                        className="rail-thread-input"
                        autoFocus
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        onBlur={() => {
                          void api.invoke(IPC.threadRename, th.id, draft.trim() || th.title)
                          setEditing('')
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                          if (e.key === 'Escape') setEditing('')
                        }}
                        onClick={(e) => e.stopPropagation()}
                      />
                    ) : (
                      <>
                        <div className="rt-meta">
                          <span className="rt-title">{label}</span>
                          <small>{relTimeShort(th.updatedAt, locale)}</small>
                        </div>
                        <div className="rt-actions">
                          <button
                            className="rail-icon"
                            title={t('threads.rename')}
                            aria-label={t('threads.rename')}
                            onClick={(e) => {
                              e.stopPropagation()
                              setDraft(th.title)
                              setEditing(th.id)
                            }}
                          >
                            <Pencil size={11} />
                          </button>
                          <button
                            className="rail-icon"
                            title={t('threads.delete')}
                            aria-label={t('threads.delete')}
                            onClick={(e) => {
                              e.stopPropagation()
                              void api.invoke(IPC.threadDelete, th.id)
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {otherItems.map((it) => (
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
