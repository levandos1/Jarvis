import { useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Edit3, Mic, Play, Plus, Trash2, X } from 'lucide-react'
import type { Routine, RoutineStep } from '@shared/types'
import { api, IPC } from '../api'
import { STEP_TYPES, STEP_HINT, parseStep, stepText } from '@shared/routine-steps'
import { useApp, useT } from '../store'

const blank = (type: RoutineStep['type']): RoutineStep => parseStep(type, type === 'wait' ? '500' : '')

let rowSeq = 0
const newRow = (step: RoutineStep) => ({ key: `s${++rowSeq}`, step, draft: undefined as string | undefined })

function Editor({ initial, onClose }: { initial: Partial<Routine>; onClose: () => void }) {
  const { t, locale } = useT()
  const [name, setName] = useState(initial.name ?? '')
  const [phrases, setPhrases] = useState<string[]>(initial.phrases ?? [])
  const [draft, setDraft] = useState('')
  const [rows, setRows] = useState(() => (initial.steps ?? [blank('say')]).map(newRow))
  const parseDraftPhrases = (raw: string) => raw.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean)
  const addPhrase = () => {
    const incoming = parseDraftPhrases(draft)
    if (incoming.length) setPhrases([...phrases, ...incoming.filter((p) => !phrases.includes(p))])
    setDraft('')
  }
  const canSave = Boolean(name.trim() && (phrases.length > 0 || parseDraftPhrases(draft).length > 0))
  const save = async () => {
    if (!canSave) return
    const nextPhrases = [...phrases]
    for (const p of parseDraftPhrases(draft)) if (!nextPhrases.includes(p)) nextPhrases.push(p)
    setPhrases(nextPhrases)
    setDraft('')
    await api.invoke(IPC.routinesSave, { id: initial.id, name: name.trim(), phrases: nextPhrases, steps: rows.map((r) => r.step) })
    onClose()
  }
  return (
    <motion.div className="modal-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onMouseDown={onClose}>
      <motion.div className="modal" initial={{ y: 24, scale: 0.97, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }} exit={{ y: 12, opacity: 0 }} onMouseDown={(e) => e.stopPropagation()}>
        <h2>{initial.id ? t('routines.edit') : t('routines.new')}</h2>
        <label className="field-label">{t('routines.name')}</label>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Hello" autoFocus />
        <label className="field-label">{t('routines.phrases')}</label>
        <div className="tags">
          {phrases.map((p) => (
            <span className="tag" key={p}>
              {p}
              <button onClick={() => setPhrases(phrases.filter((x) => x !== p))}>
                <X size={12} />
              </button>
            </span>
          ))}
          <input value={draft} placeholder="+" onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ',') && (e.preventDefault(), addPhrase())} onBlur={addPhrase} />
        </div>
        <label className="field-label">{t('routines.steps')}</label>
        {rows.map((row, i) => {
          const s = row.step
          return (
            <div className="step-edit" key={row.key}>
              <select
                className="select"
                value={s.type}
                onChange={(e) => {
                  const next = blank(e.target.value as RoutineStep['type'])
                  setRows(rows.map((r) => (r.key === row.key ? { ...r, step: next, draft: undefined } : r)))
                }}
              >
                {STEP_TYPES.map((x) => (
                  <option key={x} value={x}>
                    {t('step.' + x)}
                  </option>
                ))}
              </select>
              <input
                className="input"
                placeholder={STEP_HINT[s.type][locale === 'ru' ? 0 : 1]}
                value={row.draft ?? stepText(s)}
                onChange={(e) => {
                  const val = e.target.value
                  setRows(rows.map((r) => (r.key === row.key ? { ...r, draft: val, step: parseStep(r.step.type, val, r.step.after) } : r)))
                }}
              />
              <input
                className="input after"
                type="number"
                min={0}
                step={50}
                title={t('routines.afterHint')}
                placeholder={t('routines.after')}
                value={s.after ?? ''}
                onChange={(e) => setRows(rows.map((r) => (r.key === row.key ? { ...r, step: { ...r.step, after: Number(e.target.value) || undefined } } : r)))}
              />
              <button
                className="icon-btn"
                title="↑"
                disabled={i === 0}
                onClick={() => setRows(rows.map((r, j) => (j === i - 1 ? rows[i] : j === i ? rows[i - 1] : r)))}
              >
                ↑
              </button>
              <button className="icon-btn" onClick={() => setRows(rows.filter((r) => r.key !== row.key))}>
                <X size={16} />
              </button>
            </div>
          )
        })}
        <button className="btn sm" onClick={() => setRows([...rows, newRow(blank('say'))])}>
          <Plus size={14} /> {t('routines.addStep')}
        </button>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 22 }}>
          <button className="btn" onClick={onClose}>
            {t('routines.cancel')}
          </button>
          <button className="btn primary" disabled={!canSave} onClick={save}>
            {t('routines.save')}
          </button>
        </div>
      </motion.div>
    </motion.div>
  )
}

export function RoutinesPage() {
  const { t } = useT()
  const routines = useApp((s) => s.routines)
  const [editing, setEditing] = useState<Partial<Routine> | null>(null)

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{t('routines.title')}</h1>
          <p>{t('routines.sub')}</p>
        </div>
        <button className="btn primary" onClick={() => setEditing({})}>
          <Plus size={16} /> {t('routines.new')}
        </button>
      </div>
      <div className="scroll">
        {routines.length === 0 ? (
          <div className="empty" style={{ marginTop: 80 }}>
            <Mic size={34} style={{ color: 'var(--accent)', marginBottom: 14 }} />
            <div>{t('routines.empty')}</div>
          </div>
        ) : (
          <div className="grid">
            <AnimatePresence>
              {routines.map((r) => (
                <motion.div key={r.id} className="glass rcard" initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.95 }}>
                  <div>
                    <h4>{r.name}</h4>
                    <div className="tags" style={{ marginTop: 8 }}>
                      {r.phrases.map((p) => (
                        <span key={p} className="tag" style={{ padding: '3px 11px' }}>
                          “{p}”
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className="steps">
                    {r.steps.map((s, i) => (
                      <div className="step" key={i}>
                        <em className="step-idx">{String(i + 1).padStart(2, '0')}</em>
                        <b>{t('step.' + s.type)}</b>
                        <span>
                          {stepText(s)}
                          {s.after ? ` · ${s.after} ms` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="actions">
                    <button className="btn sm primary" onClick={() => api.invoke(IPC.routinesRun, r.id)}>
                      <Play size={13} /> {t('routines.run')}
                    </button>
                    <button className="btn sm" onClick={() => setEditing(r)}>
                      <Edit3 size={13} /> {t('routines.edit')}
                    </button>
                    <button
                      className="btn sm danger"
                      onClick={() => void api.invoke(IPC.routinesDelete, r.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>
      <AnimatePresence>{editing && <Editor key={editing.id ?? 'new'} initial={editing} onClose={() => setEditing(null)} />}</AnimatePresence>
    </div>
  )
}
