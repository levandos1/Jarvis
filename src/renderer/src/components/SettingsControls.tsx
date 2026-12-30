import { ReactNode, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'

function useThrottledValue<T>(value: T, onChange: (v: T) => void, delayMs = 80, accept: (v: T) => boolean = () => true) {
  const [draft, setDraft] = useState<T>(value)
  const timerRef = useRef<number | null>(null)
  const pendingRef = useRef<T | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    if (accept(value)) setDraft(value)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  const flush = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (pendingRef.current !== null) {
      const next = pendingRef.current
      pendingRef.current = null
      onChangeRef.current(next)
    }
  }

  useEffect(() => () => flush(), [])

  const schedule = (v: T) => {
    setDraft(v)
    pendingRef.current = v
    if (timerRef.current !== null) return
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      if (pendingRef.current !== null) {
        const next = pendingRef.current
        pendingRef.current = null
        onChangeRef.current(next)
      }
    }, delayMs)
  }

  return { draft, schedule, flush }
}

export function Row({ label, hint, children, col }: { label: string; hint?: string; children: ReactNode; col?: boolean }) {
  return (
    <div className={'row' + (col ? ' col' : '')}>
      <div className="lbl">
        <b>{label}</b>
        {hint && <small>{hint}</small>}
      </div>
      <div className="ctl">{children}</div>
    </div>
  )
}

export function Group({ title, hint, children }: { title?: string; hint?: string; children: ReactNode }) {
  return (
    <section className="sgroup">
      {title && (
        <header>
          <h4>{title}</h4>
          {hint && <p>{hint}</p>}
        </header>
      )}
      <div className="sbody glass">{children}</div>
    </section>
  )
}

export const Switch = ({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) => (
  <button
    type="button"
    role="switch"
    aria-checked={on}
    aria-label={label}
    className={'switch' + (on ? ' on' : '')}
    onClick={() => onChange(!on)}
  />
)

export function Slider({ value, min, max, step, onChange }: { value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  const { draft, schedule, flush } = useThrottledValue(value, onChange)
  const p = ((draft - min) / (max - min)) * 100
  return (
    <>
      <input
        className="slider"
        type="range"
        min={min}
        max={max}
        step={step}
        value={draft}
        style={{ ['--p' as any]: p + '%' }}
        onChange={(e) => schedule(Number(e.target.value))}
        onPointerUp={flush}
        onKeyUp={flush}
        onBlur={flush}
      />
      <span style={{ minWidth: 38, textAlign: 'right', color: 'var(--text-2)', fontVariantNumeric: 'tabular-nums' }}>{draft.toFixed(step < 1 ? 2 : 0)}</span>
    </>
  )
}

export function AccentPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const isHex = (v: string) => /^#[0-9a-fA-F]{6}$/.test(v)
  const { draft, schedule, flush } = useThrottledValue(isHex(value) ? value : '#38d6ff', onChange, 80, isHex)
  return (
    <label className="swatch-picker" title="Custom hex color">
      <input type="color" value={draft} onChange={(e) => schedule(e.target.value)} onBlur={flush} />
      <span>{draft.toUpperCase()}</span>
    </label>
  )
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map(([v, l]) => (
        <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  )
}

export function Tags({ values, onChange }: { values: string[]; onChange: (v: string[]) => void }) {
  const [draft, setDraft] = useState('')
  const add = () => {
    const v = draft.trim().toLowerCase()
    if (v && !values.includes(v)) onChange([...values, v])
    setDraft('')
  }
  return (
    <div className="tags" style={{ justifyContent: 'flex-end' }}>
      {values.map((v) => (
        <span className="tag" key={v}>
          {v}
          <button onClick={() => onChange(values.filter((x) => x !== v))}>
            <X size={12} />
          </button>
        </span>
      ))}
      <input value={draft} placeholder="+ phrase" onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} onBlur={add} />
    </div>
  )
}

export function HotkeyInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [rec, setRec] = useState(false)
  return (
    <button
      className="btn"
      style={{ minWidth: 190, justifyContent: 'center', borderColor: rec ? 'var(--accent)' : undefined }}
      onClick={() => setRec(true)}
      onKeyDown={(e) => {
        if (!rec) return
        e.preventDefault()
        if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return
        const parts = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean) as string[]
        const key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toUpperCase() : e.key
        if (!parts.length && !/^F\d+$/.test(key)) return
        onChange([...parts, key].join('+'))
        setRec(false)
      }}
      onBlur={() => setRec(false)}
    >
      {rec ? 'Press keys…' : value.replace('Control', 'Ctrl') || '—'}
    </button>
  )
}
