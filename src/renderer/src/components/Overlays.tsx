import { useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, CheckCircle2, Download, FolderOpen, Loader2, ShieldCheck } from 'lucide-react'
import type { PermissionRequest } from '@shared/types'
import { Orb } from './Orb'
import { api, IPC } from '../api'
import { useApp, useT } from '../store'

export function PermissionStack({ inline }: { inline?: boolean }) {
  const perms = useApp((s) => s.permissions)
  const { t } = useT()
  const [answer, setAnswer] = useState('')
  const reply = (r: PermissionRequest, a: any) => {
    api.invoke(IPC.permissionReply, r.id, a)
    useApp.setState((s) => ({ permissions: s.permissions.filter((p) => p.id !== r.id) }))
    setAnswer('')
  }
  return (
    <div className={'perm-stack' + (inline ? ' inline' : '')}>
      <AnimatePresence>
        {perms.map((r) => (
          <motion.div key={r.id} className="perm" initial={inline ? { opacity: 0 } : { opacity: 0, x: 60, scale: 0.95 }} animate={inline ? { opacity: 1 } : { opacity: 1, x: 0, scale: 1 }} exit={inline ? { opacity: 0 } : { opacity: 0, x: 60 }} transition={inline ? { duration: 0.18 } : { type: 'spring', stiffness: 380, damping: 30 }}>
            <div className="t">{r.kind === 'question' ? t('perm.question') : t('perm.title')}</div>
            <div className="q">{r.title}</div>
            {r.detail && <code>{r.detail}</code>}
            {r.hint && (
              <div className="perm-hint">
                <i /> {r.hint}
              </div>
            )}
            {r.kind === 'permission' ? (
              <div className="btns">
                <button className="btn primary sm" onClick={() => reply(r, 'once')}>
                  <ShieldCheck size={14} /> {t('perm.allow')}
                </button>
                {!r.id.startsWith('ctl-') && (
                  <button className="btn sm" onClick={() => reply(r, 'always')}>
                    {t('perm.always')}
                  </button>
                )}
                <button className="btn sm danger" onClick={() => reply(r, 'reject')}>
                  {t('perm.deny')}
                </button>
              </div>
            ) : (
              <>
                {r.options && r.options.length > 0 && (
                  <div className="btns" style={{ marginBottom: 10 }}>
                    {r.options.map((o) => (
                      <button key={o} className="btn sm" onClick={() => reply(r, r.id.startsWith('ask-') ? o : [o])}>
                        {o}
                      </button>
                    ))}
                  </div>
                )}
                <div className="field" style={{ display: 'flex', gap: 8 }}>
                  <input className="input" placeholder={t('perm.answerPlaceholder')} value={answer} onChange={(e) => setAnswer(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && answer.trim() && reply(r, r.id.startsWith('ask-') ? answer : [answer])} />
                </div>
              </>
            )}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}

function fmtBytes(b: number): string {
  if (!b || b < 0) return '—'
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`
  return `${Math.round(b / 1024 ** 2)} MB`
}

function storageErrText(err: string | undefined, t: (k: string) => string): string {
  if (err === 'TARGET_SAME') return t('storage.err.same')
  if (err === 'TARGET_INSIDE_CURRENT' || err === 'CURRENT_INSIDE_TARGET') return t('storage.err.nested')
  if (err === 'INSUFFICIENT_SPACE') return t('storage.err.space')
  if (err === 'TARGET_NOT_WRITABLE') return t('storage.err.write')
  return err || ''
}

export function SetupModal() {
  const { t } = useT()
  const assets = useApp((s) => s.assets)
  const progress = useApp((s) => s.progress)
  const python = useApp((s) => s.python)
  const pythonDismissed = useApp((s) => s.pythonDismissed)
  const dismissPython = useApp((s) => s.dismissPythonPrompt)
  const storage = useApp((s) => s.storage)
  const storageMove = useApp((s) => s.storageMove)
  const settings = useApp((s) => s.settings)
  const patch = useApp((s) => s.patchSettings)
  const download = useApp((s) => s.downloadAssets)
  const close = useApp((s) => s.closeSetup)
  const [key, setKey] = useState(settings.apiKey)
  const [started, setStarted] = useState(settings.setupDone)
  const [moveErr, setMoveErr] = useState('')
  const [moving, setMoving] = useState(false)

  // The main process downloads missing models by itself after first launch confirmation; already installed items are skipped.
  const required = assets.filter((a) => a.required)
  const needed = required.filter((a) => !a.installed)
  const isBusyPhase = (phase?: string) => phase === 'downloading' || phase === 'extracting' || phase === 'installing'
  const busy = required.some((a) => isBusyPhase(progress[a.id]?.phase))
  const failed = !busy && needed.some((a) => progress[a.id]?.phase === 'error')
  const waitingFirstConfirm = !started && !settings.setupDone && needed.length > 0 && !busy
  const f5Installed = assets.some((a) => a.id === 'f5-jarvis-voice' && a.installed)
  const f5Busy = isBusyPhase(progress['f5-jarvis-voice']?.phase)
  const needsPythonOffer = !f5Installed && !f5Busy && !!python && python.status !== 'ok'
  const showPythonCard = started && needsPythonOffer && !pythonDismissed
  const doneCount = required.filter((a) => a.installed || progress[a.id]?.phase === 'done' || progress[a.id]?.phase === 'skipped').length
  const totalCount = required.length || 1
  const totalMB = required.reduce((n, a) => n + a.sizeMB, 0) || 1
  const doneMB = required.reduce((n, a) => {
    const p = progress[a.id]
    if (a.installed || p?.phase === 'done' || p?.phase === 'skipped') return n + a.sizeMB
    if (p && p.total) return n + (a.sizeMB * Math.min(p.received, p.total)) / p.total
    return n
  }, 0)
  const overallPct = Math.min(100, Math.round((doneMB / totalMB) * 100))
  const foundVersions = python?.found.map((c) => `${c.version}${c.arch !== 'x64' ? ` (${c.arch})` : ''}`).join(', ') || ''
  const lowDisk = !!storage && storage.freeBytes > 0 && storage.freeBytes < 10 * 1024 ** 3
  const changeFolder = async () => {
    setMoveErr('')
    const pick = await api.invoke('storage:pick')
    if (!pick || pick.canceled) return
    if (pick.error) {
      setMoveErr(storageErrText(pick.error, t))
      return
    }
    setMoving(true)
    try {
      await api.invoke('storage:move', pick.targetDir)
    } catch (e: any) {
      setMoveErr(storageErrText(String(e?.message || e), t))
      setMoving(false)
    }
  }
  const startInstall = async () => {
    if (key.trim() !== settings.apiKey) await patch({ apiKey: key.trim() })
    await patch({ setupDone: true })
    setStarted(true)
    await api.invoke('setup:start')
  }
  const finish = async () => {
    if (key.trim() !== settings.apiKey) await patch({ apiKey: key.trim() })
    close()
  }
  return (
    <motion.div className="modal-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
      <motion.div className="modal setup" initial={{ y: 30, scale: 0.96, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }}>
        <div className="hero">
          <Orb state={busy || moving ? 'thinking' : 'idle'} size={190} accent={settings.accent} variant={settings.orbStyle} />
        </div>
        <h2 style={{ textAlign: 'center' }}>{t('setup.title')}</h2>
        <p style={{ textAlign: 'center', color: 'var(--muted)', margin: '4px 0 6px' }}>{t('setup.sub')}</p>
        <label className="field-label">{t('setup.apiKey')}</label>
        <input className="input" type="password" placeholder="sk-…" value={key} onChange={(e) => setKey(e.target.value)} />
        {storage && (
          <div className="storage-card">
            <div className="storage-card-head">
              <small style={{ color: 'var(--muted)', fontFamily: 'var(--mono)' }}>{t('setup.folderHint')}</small>
              <span className={'chip ' + (storage.mode === 'portable' ? 'ok' : '')}>{t('storage.mode.' + storage.mode)}</span>
            </div>
            <div className="storage-path">{storage.dataDir}</div>
            <div className="storage-meta">
              <span>{t('storage.free', { v: fmtBytes(storage.freeBytes) })}</span>
            </div>
            <div className={lowDisk ? 'storage-warn' : ''} style={lowDisk ? undefined : { fontSize: 12, color: 'var(--muted)' }}>
              {t('storage.spaceWarn')}
            </div>
            {moving && storageMove && (
              <div className={'bar active' + (storageMove.totalBytes <= 0 ? ' indeterminate' : '')}>
                <i style={{ width: `${storageMove.totalBytes > 0 ? Math.min(100, Math.round((storageMove.copiedBytes / storageMove.totalBytes) * 100)) : 38}%` }} />
              </div>
            )}
            {moveErr && <div className="asset-status bad">{t('storage.moveError', { err: moveErr })}</div>}
            <div className="storage-actions">
              <button className="btn sm" disabled={busy || moving} onClick={() => void changeFolder()}>
                {moving ? <Loader2 size={14} className="spin" /> : <FolderOpen size={14} />}
                {moving ? t('storage.moving') : t('storage.changeFolder')}
              </button>
            </div>
          </div>
        )}
        {required.length > 0 && (
          <>
            <div className="setup-overall">
              <div className="setup-overall-head">
                <span>{t('setup.overall', { done: String(doneCount), total: String(totalCount) })}</span>
                <b>{overallPct}%</b>
              </div>
              <div className={'bar' + (busy ? ' active' : '')}>
                <i style={{ width: `${overallPct}%` }} />
              </div>
            </div>
            <AnimatePresence>
              {showPythonCard && python && (
                <motion.div
                  className="python-card"
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.2 }}
                >
                  <div className="python-card-head">
                    <span className="python-card-dot" aria-hidden="true" />
                    <span>{t('python.title')}</span>
                  </div>
                  <p>
                    {python.status === 'incompatible'
                      ? t('python.incompatible', { found: foundVersions })
                      : t('python.missing')}{' '}
                    {t('python.note')}
                  </p>
                  <div className="python-card-actions">
                    <button
                      className="btn primary sm"
                      onClick={() => void download(['f5-jarvis-voice'], { allowPythonInstall: true })}
                    >
                      <Download size={14} /> {t('python.installBtn')}
                    </button>
                    <button className="btn sm" onClick={dismissPython}>
                      {t('python.laterBtn')}
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
            <div className="list">
              {required.map((a) => {
                const p = progress[a.id]
                const active = isBusyPhase(p?.phase)
                const done = a.installed || p?.phase === 'done' || p?.phase === 'skipped'
                const err = !done && p?.phase === 'error'
                const pct = p && p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0
                const indeterminate = active && (p?.phase === 'extracting' || pct === 0)
                return (
                  <div
                    className={'asset' + (active ? ' is-active' : done ? ' is-done' : err ? ' is-error' : '')}
                    key={a.id}
                  >
                    <div>
                      <div className="nm">{a.name}</div>
                      <small>{a.sizeMB} MB</small>
                    </div>
                    {done ? (
                      <span className="asset-status ok">
                        <CheckCircle2 size={14} className="check-pop" />
                        {t('setup.alreadyInstalled')}
                      </span>
                    ) : active ? (
                      <span className="asset-status active">
                        <Loader2 size={14} className="spin" />
                        {p?.detail
                          ? `${p.detail}${pct > 0 ? ` (${pct}%)` : ''}`
                          : p?.phase === 'extracting'
                            ? t('setup.extracting')
                            : p?.phase === 'installing'
                              ? t('setup.installing')
                              : `${pct}%`}
                      </span>
                    ) : err ? (
                      <span className="asset-status bad" title={p?.error}>
                        <AlertTriangle size={14} /> {t('tool.failed')}
                      </span>
                    ) : a.id === 'f5-jarvis-voice' && needsPythonOffer ? (
                      <span className="asset-status warn">
                        <AlertTriangle size={13} /> Python 3.10–3.12
                      </span>
                    ) : (
                      <span className="asset-status">{t('setup.queued')}</span>
                    )}
                    {active && (
                      <div className={'bar active' + (indeterminate ? ' indeterminate' : '')}>
                        <i style={{ width: `${Math.max(pct, indeterminate ? 38 : 2)}%` }} />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )}
        <p style={{ textAlign: 'center', color: failed ? 'var(--danger, #f87171)' : 'var(--muted)', margin: '12px 0 0', fontSize: 13 }}>
          {needed.length === 0 ? t('setup.done') : failed ? t('setup.failed') : t('setup.auto')}
          {needed.length > 0 && !failed && <><br /><small style={{ opacity: 0.8 }}>{t('setup.skipNote')}</small></>}
        </p>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
          {failed && (
            <button className="btn" onClick={() => void download(needed.map((a) => a.id))}>
              <Download size={16} /> {t('setup.retry')}
            </button>
          )}
          {waitingFirstConfirm ? (
            <button className="btn primary" disabled={moving} onClick={() => void startInstall()}>
              <Download size={16} /> {t('setup.startInstall')}
            </button>
          ) : (
            <button className="btn primary" onClick={finish}>
              {needed.length && !failed ? t('setup.background') : t('setup.continue')}
            </button>
          )}
        </div>
      </motion.div>
    </motion.div>
  )
}
