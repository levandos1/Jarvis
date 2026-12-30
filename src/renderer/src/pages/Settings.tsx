import { ReactNode, useEffect, useRef, useState } from 'react'
import { Bot, Plug, Download, Eye, FolderOpen, Info, Loader2, Mic, SlidersHorizontal, Cpu, Volume2, X, Check } from 'lucide-react'
import type { Settings, UpdateState } from '@shared/types'
import { api, IPC } from '../api'
import { useApp, useT } from '../store'
import { ProviderPanel, openUrl } from '../components/ProviderPanel'
import { ConnectorsPanel } from '../components/ConnectorsPanel'

type Tab = 'general' | 'agent' | 'connectors' | 'listening' | 'voice' | 'models' | 'about'
const TABS: { id: Tab; icon: typeof Bot; label: string; desc: string }[] = [
  { id: 'general', icon: SlidersHorizontal, label: 'st.general', desc: 'st.general.d' },
  { id: 'agent', icon: Bot, label: 'st.agent', desc: 'st.agent.d' },
  { id: 'connectors', icon: Plug, label: 'settings.connectors', desc: 'st.connectors.d' },
  { id: 'listening', icon: Mic, label: 'st.listening', desc: 'st.listening.d' },
  { id: 'voice', icon: Volume2, label: 'st.voice', desc: 'st.voice.d' },
  { id: 'models', icon: Cpu, label: 'st.models', desc: 'st.models.d' },
  { id: 'about', icon: Info, label: 'st.about', desc: 'st.about.d' }
]

const ACCENTS = ['#38d6ff', '#3df0a8', '#ffb84d', '#ff6b35', '#ff5a5f', '#5c8aff', '#a3ff4d', '#e4edf7']

function Row({ label, hint, children, col, wide }: { label: string; hint?: string; children: ReactNode; col?: boolean; wide?: boolean }) {
  return (
    <div className={'row' + (col ? ' col' : '')}>
      <div className="lbl">
        <b>{label}</b>
        {hint && <small>{hint}</small>}
      </div>
      <div className={'ctl' + (wide ? ' wide' : '')}>{children}</div>
    </div>
  )
}

function Group({ title, hint, children }: { title?: string; hint?: string; children: ReactNode }) {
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

const Switch = ({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) => <button className={'switch' + (on ? ' on' : '')} onClick={() => onChange(!on)} />

function Slider({ value, min, max, step, onChange }: { value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState(value)
  const timerRef = useRef<number | null>(null)
  const pendingRef = useRef<number | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  useEffect(() => {
    setDraft(value)
  }, [value])
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = null
    if (pendingRef.current !== null) {
      const next = pendingRef.current
      pendingRef.current = null
      onChangeRef.current(next)
    }
  }, [])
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
  const schedule = (v: number) => {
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
    }, 80)
  }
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

function AccentPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState(/^#[0-9a-fA-F]{6}$/.test(value) ? value : '#38d6ff')
  const timerRef = useRef<number | null>(null)
  const pendingRef = useRef<string | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  useEffect(() => {
    if (/^#[0-9a-fA-F]{6}$/.test(value)) setDraft(value)
  }, [value])
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = null
    if (pendingRef.current !== null) {
      const next = pendingRef.current
      pendingRef.current = null
      onChangeRef.current(next)
    }
  }, [])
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
  const schedule = (v: string) => {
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
    }, 80)
  }
  return (
    <label className="swatch-picker" title="Custom hex color">
      <input type="color" value={draft} onChange={(e) => schedule(e.target.value)} onBlur={flush} />
      <span>{draft.toUpperCase()}</span>
    </label>
  )
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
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

function Tags({ values, onChange }: { values: string[]; onChange: (v: string[]) => void }) {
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

function HotkeyInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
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

export function SettingsPage() {
  const { t } = useT()
  const s = useApp((x) => x.settings)
  const patch = useApp((x) => x.patchSettings)
  const models = useApp((x) => x.models)
  const assets = useApp((x) => x.assets)
  const progress = useApp((x) => x.progress)
  const python = useApp((x) => x.python)
  const storage = useApp((x) => x.storage)
  const storageMove = useApp((x) => x.storageMove)
  const loadStorage = useApp((x) => x.loadStorage)
  const fetchModels = useApp((x) => x.fetchModels)
  const download = useApp((x) => x.downloadAssets)
  const [moveTarget, setMoveTarget] = useState('')
  const [moveErr, setMoveErr] = useState('')
  const [movingStorage, setMovingStorage] = useState(false)
  const [mics, setMics] = useState<MediaDeviceInfo[]>([])
  const [keyDraft, setKeyDraft] = useState(s.apiKey)
  const [fetching, setFetching] = useState(false)
  const [ocr, setOcr] = useState('')
  const [extra, setExtra] = useState<{ id: string; name: string; lang: 'ru' | 'en' | 'both' }[]>([])
  const [info, setInfo] = useState<any>(null)
  const [upd, setUpd] = useState<UpdateState | null>(null)
  const [tab, setTabState] = useState<Tab>(() => {
    try {
      const v = localStorage.getItem('jarvis.settingsTab') as Tab | null
      return v && TABS.some((x) => x.id === v) ? v : 'general'
    } catch {
      return 'general'
    }
  })
  const setTab = (v: Tab) => {
    setTabState(v)
    try {
      localStorage.setItem('jarvis.settingsTab', v)
    } catch {}
  }

  useEffect(() => {
    return api.on('update:changed', (u: UpdateState) => setUpd(u))
  }, [])
  useEffect(() => {
    if (tab !== 'listening' || mics.length > 0) return
    let cancelled = false
    const listMics = async () => {
      try {
        let devs = await navigator.mediaDevices.enumerateDevices()
        let inputs = devs.filter((x) => x.kind === 'audioinput')
        if (inputs.length > 0 && inputs.every((x) => !x.label)) {
          try {
            const st = await navigator.mediaDevices.getUserMedia({ audio: true })
            st.getTracks().forEach((tr) => tr.stop())
            devs = await navigator.mediaDevices.enumerateDevices()
            inputs = devs.filter((x) => x.kind === 'audioinput')
          } catch {}
        }
        if (!cancelled) setMics(inputs)
      } catch {}
    }
    void listMics()
    return () => {
      cancelled = true
    }
  }, [tab, mics.length])
  const ocrLoadedRef = useRef(false)
  useEffect(() => {
    if (tab === 'models') {
      void loadStorage()
      if (!ocrLoadedRef.current) {
        ocrLoadedRef.current = true
        void api.invoke('ocr:langs').then((l: string) => setOcr(l || ''))
      }
    }
    if (tab === 'agent' || tab === 'connectors') {
      void api.invoke('agent:wake') // provider / connector lists need the agent server
    }
    if (tab === 'about') {
      void api.invoke('app:info').then((i: any) => setInfo(i))
      void api.invoke('update:state').then((u: UpdateState) => setUpd(u))
    }
  }, [tab, loadStorage])
  useEffect(() => setKeyDraft(s.apiKey), [s.apiKey])
  useEffect(() => {
    if (tab !== 'voice' && tab !== 'models') return
    void api.invoke('voice:extra').then((v: any) => setExtra(v ?? []))
  }, [tab, assets])

  const voices = assets.filter((a) => a.kind === 'tts' && a.id !== 'piper-runtime' && a.id !== 'f5-jarvis-voice' && a.installed)
  const ruVoices = voices.filter((v) => v.id.startsWith('ru_') || v.id.includes('-ru'))
  const enVoices = voices.filter((v) => v.id.startsWith('jarvis'))
  const hasF5 = extra.some((x) => x.id.startsWith('xtts'))
  const f5Prog = progress['f5-jarvis-voice']
  const f5Busy = !!(f5Prog && (f5Prog.phase === 'downloading' || f5Prog.phase === 'extracting' || f5Prog.phase === 'installing'))
  const f5Pct = f5Prog && f5Prog.total ? Math.min(100, Math.round((f5Prog.received / f5Prog.total) * 100)) : 0
  const pythonOk = python?.status === 'ok'
  const pythonFoundText = python?.found.map((c) => `${c.version}${c.arch !== 'x64' ? ` (${c.arch})` : ''}`).join(', ') || ''
  const sttOptions: [Settings['sttModel'], string][] = (
    [
      ['parakeet-en', 'Parakeet'],
      ['whisper-base', 'Whisper base'],
      ['whisper-small', 'small'],
      ['whisper-turbo', 'turbo']
    ] as [Settings['sttModel'], string][]
  ).filter(([id]) => assets.some((a) => a.id === id && a.installed))
  const preview = (voice: string, text: string) => api.invoke('voice:preview', text, voice)

  const modelList = models.length ? models : []
  const has = (id: string) => modelList.some((m) => m.id === id)

  const cur = TABS.find((x) => x.id === tab)!
  const engine = s.voiceRu.startsWith('xtts:') ? 'clone' : 'piper'

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{t('settings.title')}</h1>
        </div>
      </div>
      <div className="settings-shell">
        <nav className="subnav">
          {TABS.map(({ id, icon: Icon, label }) => (
            <button key={id} className={'subnav-item' + (tab === id ? ' on' : '')} onClick={() => setTab(id)}>
              <Icon size={16} />
              <span>{t(label)}</span>
            </button>
          ))}
        </nav>

        <div className="scroll settings-pane" key={tab}>
          <div className="pane-inner">
            <header className="pane-head">
              <h2>{t(cur.label)}</h2>
              <p>{t(cur.desc)}</p>
            </header>

            {tab === 'general' && (
              <>
                <Group title={t('sg.look')}>
                  <Row label={t('settings.accent')}>
                    <div className="swatches">
                      {ACCENTS.map((c) => (
                        <button
                          key={c}
                          className={'swatch' + (s.accent.toLowerCase() === c.toLowerCase() ? ' on' : '')}
                          style={{ ['--c' as any]: c }}
                          title={c.toUpperCase()}
                          aria-label={`Accent ${c}`}
                          onClick={() => patch({ accent: c })}
                        />
                      ))}
                      <AccentPicker value={s.accent} onChange={(c) => patch({ accent: c })} />
                    </div>
                  </Row>
                  <Row label={t('settings.orbStyle')}>
                    <Seg
                      value={s.orbStyle ?? 'holo'}
                      options={[
                        ['holo', t('settings.orbStyle.holo')],
                        ['radar', t('settings.orbStyle.radar')]
                      ]}
                      onChange={(v) => patch({ orbStyle: v })}
                    />
                  </Row>
                  <Row label={t('settings.theme')}>
                    <Seg value={s.theme} options={[['dark', 'Dark'], ['light', 'Light'], ['system', 'Auto']]} onChange={(v) => patch({ theme: v })} />
                  </Row>
                  <Row label={t('settings.language')}>
                    <Seg value={s.interfaceLang} options={[['auto', 'Auto'], ['ru', 'RU'], ['en', 'EN']]} onChange={(v) => patch({ interfaceLang: v })} />
                  </Row>
                </Group>
                <Group title={t('sg.startup')}>
                  <Row label={t('settings.hud')}>
                    <Seg value={s.hudCorner} options={[['tl', '↖'], ['tr', '↗'], ['bl', '↙'], ['br', '↘'], ['custom', t('settings.hudCustom')]]} onChange={(v) => patch({ hudCorner: v })} />
                  </Row>
                  {s.hudCorner === 'custom' && (
                    <>
                      <Row label={t('settings.hudX')}>
                        <Slider value={s.hudX} min={0} max={100} step={1} onChange={(v) => patch({ hudX: v })} />
                      </Row>
                      <Row label={t('settings.hudY')}>
                        <Slider value={s.hudY} min={0} max={100} step={1} onChange={(v) => patch({ hudY: v })} />
                      </Row>
                    </>
                  )}
                  <Row label={t('settings.hudSize')}>
                    <Slider value={s.hudSize} min={80} max={260} step={10} onChange={(v) => patch({ hudSize: v })} />
                  </Row>
                  <Row label={t('settings.hudMode')}>
                    <Seg
                      value={s.hudMode}
                      options={[
                        ['always', t('settings.hudMode.always')],
                        ['active', t('settings.hudMode.active')]
                      ]}
                      onChange={(v) => patch({ hudMode: v })}
                    />
                  </Row>
                  <Row label={t('settings.subtitles')}>
                    <Switch on={s.showSubtitles} onChange={(v) => patch({ showSubtitles: v })} />
                  </Row>
                  <Row label={t('settings.autostart')}>
                    <Switch on={s.autoStart} onChange={(v) => patch({ autoStart: v })} />
                  </Row>
                  <Row label={t('settings.startMin')}>
                    <Switch on={s.startMinimized} onChange={(v) => patch({ startMinimized: v })} />
                  </Row>
                </Group>
              </>
            )}

            {tab === 'agent' && (
              <>
                <Group title={t('sg.model')}>
                  <ProviderPanel />
                  <Row label={t('settings.vision')} hint={t('settings.visionHint')} col>
                    <select className="select" value={s.visionModel === 'opencode/nemotron-3.5-super-vl-free' ? 'auto' : s.visionModel} onChange={(e) => patch({ visionModel: e.target.value })}>
                      <option value="auto">{t('settings.visionAuto')}</option>
                      {s.visionModel !== 'auto' && !modelList.some((m) => m.id === s.visionModel) && <option value={s.visionModel}>{s.visionModel}</option>}
                      {modelList
                        .filter((m) => m.vision || m.id === 'opencode/nemotron-3.5-super-vl-free')
                        .map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                            {m.free ? ' · free' : ''}
                          </option>
                        ))}
                    </select>
                  </Row>
                </Group>
                <Group title={t('sg.behavior')}>
                  <Row label={t('settings.permissions')} col>
                    <Seg
                      value={s.permissionMode}
                      options={[
                        ['ask', t('settings.perm.ask')],
                        ['safe-auto', t('settings.perm.safe')],
                        ['full-auto', t('settings.perm.full')]
                      ]}
                      onChange={(v) => patch({ permissionMode: v })}
                    />
                  </Row>
                  <Row label={t('settings.agentIdle')} hint={t('settings.agentIdleHint')}>
                    <Slider value={s.agentIdleMinutes} min={0} max={60} step={5} onChange={(v) => patch({ agentIdleMinutes: v })} />
                  </Row>
                  <Row label={t('settings.autoNew')} hint={t('settings.autoNewHint')}>
                    <Slider value={s.autoNewThreadMinutes} min={0} max={180} step={5} onChange={(v) => patch({ autoNewThreadMinutes: v })} />
                  </Row>
                  <Row label={t('settings.cwd')}>
                    <input className="input" placeholder="C:\Users\you" defaultValue={s.cwd} onBlur={(e) => patch({ cwd: e.target.value })} />
                  </Row>
                </Group>
                <Group title={t('sg.instructions')}>
                  <Row label={t('settings.custom')} hint={t('settings.customHint')} col>
                    <textarea className="textarea" defaultValue={s.customSystemPrompt} onBlur={(e) => patch({ customSystemPrompt: e.target.value })} />
                  </Row>
                </Group>
              </>
            )}

            {tab === 'connectors' && (
              <Group>
                <ConnectorsPanel />
              </Group>
            )}

            {tab === 'listening' && (
              <>
                <Group title={t('sg.wake')}>
                  <Row label={t('settings.wakeEnabled')}>
                    <Switch on={s.wakeEnabled} onChange={(v) => patch({ wakeEnabled: v })} />
                  </Row>
                  <Row label={t('settings.wakePhrases')} col>
                    <Tags values={s.wakePhrases} onChange={(v) => patch({ wakePhrases: v })} />
                  </Row>
                  <Row label={t('settings.wakeSens')}>
                    <Slider value={s.wakeSensitivity} min={0.1} max={1} step={0.05} onChange={(v) => patch({ wakeSensitivity: v })} />
                  </Row>
                  <Row label={t('settings.ack')} hint={t('settings.ackHint')}>
                    <Seg
                      value={s.wakeAck}
                      options={[
                        ['always', t('settings.ack.always')],
                        ['wake-only', t('settings.ack.wake')],
                        ['off', t('settings.ack.off')]
                      ]}
                      onChange={(v) => patch({ wakeAck: v })}
                    />
                  </Row>
                  <Row label={t('settings.listenWindow')} hint={t('settings.listenWindowHint')}>
                    <Slider value={s.followupSeconds} min={3} max={15} step={1} onChange={(v) => patch({ followupSeconds: v })} />
                  </Row>
                </Group>
                <Group title={t('sg.recognition')}>
                  <Row label={t('settings.mic')}>
                    <select className="select" value={s.micDeviceId} onChange={(e) => patch({ micDeviceId: e.target.value })}>
                      <option value="default">System default</option>
                      {mics.map((m) => (
                        <option key={m.deviceId} value={m.deviceId}>
                          {m.label || m.deviceId.slice(0, 8)}
                        </option>
                      ))}
                    </select>
                  </Row>
                  {sttOptions.length > 0 && (
                    <Row label={t('settings.stt')}>
                      <Seg value={s.sttModel} options={sttOptions} onChange={(v) => patch({ sttModel: v })} />
                    </Row>
                  )}
                  <Row label={t('settings.sttLang')}>
                    <Seg value={s.sttLanguage} options={[['auto', 'Auto'], ['ru', 'RU'], ['en', 'EN']]} onChange={(v) => patch({ sttLanguage: v })} />
                  </Row>
                </Group>
                <Group title={t('sg.shortcut')}>
                  <Row label={t('settings.hotkey')}>
                    <HotkeyInput value={s.hotkey} onChange={(v) => patch({ hotkey: v })} />
                  </Row>
                </Group>
              </>
            )}

            {tab === 'voice' && (
              <>
                <Group title={t('sg.engine')}>
                  {hasF5 ? (
                    <Row label={t('voice.localEngine')}>
                      <Seg
                        value={s.voiceRu.startsWith('xtts:') ? 'clone' : 'piper'}
                        options={[
                          ['piper', t('settings.engine.piper')],
                          ['clone', t('settings.engine.clone')]
                        ]}
                        onChange={(v) => patch(v === 'clone' ? { voiceRu: 'xtts:jarvis', voiceEn: 'jarvis-high' } : { voiceRu: 'ru_RU-jarvis-medium', voiceEn: 'jarvis-high' })}
                      />
                    </Row>
                  ) : (
                    <>
                      <Row
                        label={t('voice.localEngine')}
                        hint={
                          f5Prog?.phase === 'error'
                            ? f5Prog.error
                            : f5Busy && f5Prog?.detail
                              ? f5Prog.detail
                              : pythonOk && python?.compatible
                                ? t('python.ok', { v: python.compatible.version })
                                : t('voice.f5NotInstalled')
                        }
                      >
                        <button
                          className="btn sm"
                          disabled={f5Busy}
                          onClick={() => download(['f5-jarvis-voice'], { allowPythonInstall: !pythonOk })}
                        >
                          {f5Busy ? <Loader2 size={14} className="spin" /> : <Download size={14} />}{' '}
                          {f5Busy ? `${f5Pct}%` : t('voice.installF5')}
                        </button>
                      </Row>
                      {f5Busy && (
                        <div className="inline-progress">
                          <div className="inline-progress-head">
                            <span>{f5Prog?.detail || (f5Prog?.phase === 'installing' ? t('setup.installing') : `${f5Pct}%`)}</span>
                            <b>{f5Pct}%</b>
                          </div>
                          <div className={'bar active' + (f5Pct === 0 ? ' indeterminate' : '')}>
                            <i style={{ width: `${Math.max(f5Pct, f5Pct === 0 ? 38 : 2)}%` }} />
                          </div>
                        </div>
                      )}
                      {!f5Busy && python && python.status !== 'ok' && (
                        <div style={{ padding: '0 16px 12px' }}>
                          <div className="python-card" style={{ margin: 0 }}>
                            <div className="python-card-head">
                              <span className="python-card-dot" aria-hidden="true" />
                              <span>{t('python.title')}</span>
                            </div>
                            <p>
                              {python.status === 'incompatible'
                                ? t('python.incompatible', { found: pythonFoundText })
                                : t('python.missing')}{' '}
                              {t('python.note')}
                            </p>
                            <div className="python-card-actions">
                              <button className="btn primary sm" onClick={() => download(['f5-jarvis-voice'], { allowPythonInstall: true })}>
                                <Download size={14} /> {t('python.installBtn')}
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                  <Row label={t('settings.voiceEnabled')}>
                    <Switch on={s.voiceEnabled} onChange={(v) => patch({ voiceEnabled: v })} />
                  </Row>
                </Group>

                <Group title={t('sg.voices')}>
                  <Row label={t('settings.voiceRu')}>
                    <select className="select" value={s.voiceRu} onChange={(e) => patch({ voiceRu: e.target.value })}>
                      {extra.filter((v) => v.lang !== 'en').map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                      {ruVoices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                    <button className="btn sm" onClick={() => preview(s.voiceRu, 'Добрый день, сэр. Все системы работают в штатном режиме.')}>
                      {t('settings.preview')}
                    </button>
                  </Row>
                  <Row label={t('settings.voiceEn')}>
                    <select className="select" value={s.voiceEn} onChange={(e) => patch({ voiceEn: e.target.value })}>
                      {extra.filter((v) => v.lang !== 'ru').map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                      {enVoices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                    <button className="btn sm" onClick={() => preview(s.voiceEn, 'Good evening, sir. All systems are running at full capacity.')}>
                      {t('settings.preview')}
                    </button>
                  </Row>
                </Group>

                <Group title={t('sg.playback')}>
                  <Row label={t('settings.speed')}>
                    <Slider value={s.voiceSpeed} min={0.7} max={1.5} step={0.05} onChange={(v) => patch({ voiceSpeed: v })} />
                  </Row>
                  <Row label={t('settings.volume')}>
                    <Slider value={s.voiceVolume} min={0} max={1} step={0.05} onChange={(v) => patch({ voiceVolume: v })} />
                  </Row>
                  <Row label={t('settings.fx')}>
                    <Switch on={s.voiceFx} onChange={(v) => patch({ voiceFx: v })} />
                  </Row>
                  {extra.some((v) => v.id.startsWith('xtts')) && (
                    <Row label={t('settings.cloneIdle')} hint={t('settings.cloneIdleHint')}>
                      <Slider value={s.cloneIdleMinutes} min={0} max={60} step={5} onChange={(v) => patch({ cloneIdleMinutes: v })} />
                    </Row>
                  )}
                </Group>
              </>
            )}

            {tab === 'models' && (
              <>
                {storage && (
                  <Group title={t('storage.title')} hint={t('storage.hint')}>
                    <div style={{ padding: '12px 16px' }}>
                      <div className="storage-card-head" style={{ marginBottom: 6 }}>
                        <span className="storage-path">{storage.appDir}</span>
                        <span className={'chip ' + (storage.mode === 'portable' ? 'ok' : '')}>
                          {t('storage.mode.' + storage.mode)}
                        </span>
                      </div>
                      {storage.mode !== 'portable' && (
                        <div className="storage-path" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 6 }}>
                          data: {storage.dataDir}
                        </div>
                      )}
                      {storage.configDir && (
                        <div className="storage-path" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 6 }}>
                          {t('storage.configDir', { path: storage.configDir })}
                        </div>
                      )}
                      <div className="storage-meta" style={{ marginBottom: 10 }}>
                        <span>{t('storage.used', { v: storage.usedBytes >= 1024 ** 3 ? `${(storage.usedBytes / 1024 ** 3).toFixed(2)} GB` : `${Math.round(storage.usedBytes / 1024 ** 2)} MB` })}</span>
                        <span>{t('storage.free', { v: storage.freeBytes >= 1024 ** 3 ? `${(storage.freeBytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(Math.max(0, storage.freeBytes) / 1024 ** 2)} MB` })}</span>
                      </div>
                      {storage.freeBytes > 0 && storage.freeBytes < 10 * 1024 ** 3 && (
                        <div className="storage-warn" style={{ marginBottom: 10 }}>{t('storage.spaceWarn')}</div>
                      )}
                      {moveTarget && !movingStorage && (
                        <div className="python-card" style={{ marginBottom: 10 }}>
                          <div className="python-card-head">
                            <span className="python-card-dot" aria-hidden="true" />
                            <span>{t('storage.moveTarget', { path: moveTarget })}</span>
                          </div>
                          <div className="python-card-actions">
                            <button
                              className="btn primary sm"
                              onClick={async () => {
                                setMoveErr('')
                                setMovingStorage(true)
                                try {
                                  await api.invoke('storage:move', moveTarget)
                                } catch (e: any) {
                                  const msg = String(e?.message || e)
                                  setMoveErr(
                                    msg.includes('TARGET_SAME') ? t('storage.err.same')
                                      : msg.includes('INSIDE') ? t('storage.err.nested')
                                      : msg.includes('SPACE') ? t('storage.err.space')
                                      : msg.includes('WRITABLE') ? t('storage.err.write')
                                      : msg
                                  )
                                  setMovingStorage(false)
                                }
                              }}
                            >
                              {t('storage.moveConfirm')}
                            </button>
                            <button className="btn sm" onClick={() => setMoveTarget('')}>{t('routines.cancel')}</button>
                          </div>
                        </div>
                      )}
                      {movingStorage && storageMove && (
                        <div style={{ marginBottom: 10 }}>
                          <div className="inline-progress-head" style={{ marginBottom: 6 }}>
                            <span>
                              <Loader2 size={13} className="spin" style={{ verticalAlign: '-2px', marginRight: 6 }} />
                              {storageMove.detail || t('storage.moving')}
                            </span>
                            <b>{storageMove.totalBytes > 0 ? Math.min(100, Math.round((storageMove.copiedBytes / storageMove.totalBytes) * 100)) : 0}%</b>
                          </div>
                          <div className={'bar active' + (storageMove.totalBytes <= 0 ? ' indeterminate' : '')}>
                            <i style={{ width: `${storageMove.totalBytes > 0 ? Math.min(100, Math.round((storageMove.copiedBytes / storageMove.totalBytes) * 100)) : 38}%` }} />
                          </div>
                        </div>
                      )}
                      {moveErr && <div className="asset-status bad" style={{ marginBottom: 8 }}>{t('storage.moveError', { err: moveErr })}</div>}
                      <div className="storage-actions">
                        <button className="btn sm" onClick={() => void api.invoke(IPC.openPath, storage.appDir)}>
                          <FolderOpen size={14} /> {t('storage.openFolder')}
                        </button>
                        <button
                          className="btn sm"
                          disabled={movingStorage || !storage.isPackaged}
                          title={!storage.isPackaged ? t('storage.packagedOnly') : undefined}
                          onClick={async () => {
                            setMoveErr('')
                            const pick = await api.invoke('storage:pick')
                            if (!pick || pick.canceled) return
                            if (pick.error) {
                              setMoveErr(
                                pick.error === 'TARGET_SAME' ? t('storage.err.same')
                                  : pick.error === 'TARGET_INSIDE_CURRENT' || pick.error === 'CURRENT_INSIDE_TARGET' ? t('storage.err.nested')
                                  : pick.error === 'INSUFFICIENT_SPACE' ? t('storage.err.space')
                                  : pick.error === 'TARGET_NOT_WRITABLE' ? t('storage.err.write')
                                  : pick.error
                              )
                              return
                            }
                            setMoveTarget(pick.targetDir || '')
                          }}
                        >
                          {t('storage.moveBtn')}
                        </button>
                      </div>
                    </div>
                  </Group>
                )}
                <Group>
                {python && (
                  <div className="asset">
                    <div>
                      <div className="nm">
                        <b style={{ fontWeight: 500 }}>{t('python.runtime')}</b>
                      </div>
                      <small>
                        {pythonOk && python.compatible
                          ? t('python.ok', { v: python.compatible.version })
                          : python.status === 'incompatible'
                            ? t('python.incompatible', { found: pythonFoundText })
                            : t('python.missing')}
                      </small>
                    </div>
                    {pythonOk && python.compatible ? (
                      <span className="chip ok">
                        <Check size={12} /> Python {python.compatible.version}
                      </span>
                    ) : (
                      <button className="btn sm primary" disabled={f5Busy} onClick={() => download(['f5-jarvis-voice'], { allowPythonInstall: true })}>
                        <Download size={14} /> {t('python.installBtn')}
                      </button>
                    )}
                    {!pythonOk && (
                      <div style={{ gridColumn: '1 / -1', marginTop: 4 }}>
                        <small>{t('python.note')}</small>
                      </div>
                    )}
                  </div>
                )}
                {assets.map((a) => {
                  const p = progress[a.id]
                  const active = !!(p && (p.phase === 'downloading' || p.phase === 'extracting' || p.phase === 'installing'))
                  const pct = p && p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0
                  const indeterminate = active && (p.phase === 'extracting' || pct === 0)
                  return (
                    <div className={'asset' + (active ? ' is-active' : p?.phase === 'error' ? ' is-error' : '')} key={a.id}>
                      <div>
                        <div className="nm">
                          <b style={{ fontWeight: 500 }}>{a.name}</b>
                          {a.required && <span className="chip">core</span>}
                        </div>
                        <small>
                          {a.sizeMB} MB {a.note ? '· ' + a.note : ''}
                          {active && p?.detail ? ' · ' + p.detail : ''}
                          {p?.phase === 'error' ? ' · ' + p.error : ''}
                        </small>
                      </div>
                      {a.installed ? (
                        <span className="chip ok check-pop">
                          <Check size={12} /> {t('settings.installed')}
                        </span>
                      ) : (
                        <button
                          className="btn sm"
                          disabled={active}
                          onClick={() => download([a.id], a.id === 'f5-jarvis-voice' && !pythonOk ? { allowPythonInstall: true } : undefined)}
                        >
                          {active ? <Loader2 size={14} className="spin" /> : <Download size={14} />}{' '}
                          {active
                            ? p.phase === 'extracting'
                              ? t('setup.extracting')
                              : p.phase === 'installing' && pct === 0
                                ? t('setup.installing')
                                : pct + '%'
                            : t('settings.install')}
                        </button>
                      )}
                      {active && (
                        <div className={'bar active' + (indeterminate ? ' indeterminate' : '')}>
                          <i style={{ width: `${Math.max(pct, indeterminate ? 38 : 2)}%` }} />
                        </div>
                      )}
                    </div>
                  )
                })}
                <div className="asset">
                  <div>
                    <div className="nm">
                      <Eye size={15} /> <b style={{ fontWeight: 500 }}>{t('settings.ocr')}</b>
                    </div>
                    <small>
                      Windows OCR languages: {ocr || '—'}
                      {!ocr.includes('ru') ? ' · Russian missing: Settings → Time & language → Language → Add Russian' : ''}
                    </small>
                  </div>
                </div>
              </Group>
              </>
            )}

            {tab === 'about' && (
              <Group title={t('upd.title')}>
                <Row label={t('upd.version')} hint={upd?.checkedAt ? t('upd.checked', { when: new Date(upd.checkedAt).toLocaleTimeString() }) : undefined}>
                  <b>{upd?.current ?? '…'}</b>
                  {upd?.status === 'uptodate' && <span className="chip ok">{t('upd.latest')}</span>}
                  {upd?.status === 'available' && <span className="chip warn">{t('upd.available', { v: upd.version ?? '' })}</span>}
                  {upd?.status === 'downloaded' && <span className="chip ok">{t('upd.ready', { v: upd.version ?? '' })}</span>}
                  {upd?.status === 'error' && <span className="chip bad" title={upd.error}>{t('upd.error')}</span>}
                  {upd?.status === 'unsupported' && <span className="chip">{t('upd.dev')}</span>}
                </Row>
                {upd?.status === 'available' && upd.notes && (
                  <div className="about" style={{ whiteSpace: 'pre-wrap', paddingTop: 0 }}>
                    {upd.notes}
                  </div>
                )}
                {upd?.status === 'downloading' && (
                  <div style={{ padding: '4px 18px 14px' }}>
                    <div className="bar">
                      <i style={{ width: `${upd.percent ?? 0}%` }} />
                    </div>
                    <small style={{ color: 'var(--muted)' }}>{upd.percent ?? 0}%</small>
                  </div>
                )}
                <div style={{ display: 'flex', gap: 10, padding: '4px 18px 14px', flexWrap: 'wrap' }}>
                  {upd?.status === 'available' && (
                    <button className="btn sm primary" onClick={() => api.invoke('update:download')}>
                      <Download size={14} /> {t('upd.download')}
                    </button>
                  )}
                  {upd?.status === 'downloaded' && (
                    <button className="btn sm primary" onClick={() => api.invoke('update:install')}>
                      {t('upd.install')}
                    </button>
                  )}
                  {upd?.status !== 'downloading' && upd?.status !== 'downloaded' && (
                    <button className="btn sm" disabled={upd?.status === 'checking'} onClick={() => api.invoke('update:check')}>
                      {upd?.status === 'checking' ? t('upd.checking') : t('upd.check')}
                    </button>
                  )}
                </div>
                <Row label={t('upd.mode')}>
                  <Seg
                    value={s.autoUpdate}
                    options={[
                      ['ask', t('upd.mode.ask')],
                      ['auto', t('upd.mode.auto')],
                      ['off', t('upd.mode.off')]
                    ]}
                    onChange={(v) => patch({ autoUpdate: v })}
                  />
                </Row>
              </Group>
            )}

            {tab === 'about' && (
              <Group>
                {info && (
                  <div className="about">
                    <div>
                      <b>Jarvis</b> {info.version} · Electron {info.electron} · {info.platform}
                    </div>
                    <div>
                      Agent: {info.status?.opencode} · speech: {info.status?.speech} · voice engine: {info.status?.clone ?? 'off'} · recogniser: {info.asrLoaded ? 'loaded' : 'idle (unloaded)'}
                    </div>
                    <div>
                      Model: {info.model} · main process {info.mainRssMB} MB
                    </div>
                    <div style={{ wordBreak: 'break-all' }}>Data: {info.dataDir}</div>
                    {info.configDir && <div style={{ wordBreak: 'break-all' }}>Configs: {info.configDir}</div>}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 10, padding: '4px 18px 16px', flexWrap: 'wrap' }}>
                  <button className="btn sm" onClick={() => api.invoke('app:openLogs')}>
                    {t('settings.openLogs')}
                  </button>
                  <button className="btn sm" onClick={() => info && navigator.clipboard.writeText(JSON.stringify(info, null, 2))}>
                    {t('settings.copyDiag')}
                  </button>
                </div>
              </Group>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
