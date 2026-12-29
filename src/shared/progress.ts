import type { ModelAsset, SetupProgress } from './types'

export interface BannerProgress {
  activeId: string
  activeName: string
  pct: number
  detail?: string
  doneCount: number
  totalCount: number
  indeterminate: boolean
}

const ACTIVE_PHASES = new Set<SetupProgress['phase']>(['downloading', 'extracting', 'installing'])

export function isActiveSetupPhase(phase?: SetupProgress['phase']): boolean {
  return !!phase && ACTIVE_PHASES.has(phase)
}

/**
 * Computes progress for the main-screen banner directly from the currently active asset
 * so the displayed percentage always matches Settings -> Models & storage 1-to-1.
 */
export function computeBannerProgress(
  assets: ModelAsset[],
  progress: Record<string, SetupProgress>
): BannerProgress | null {
  const required = assets.filter((a) => a.required)
  const active = required.filter((a) => isActiveSetupPhase(progress[a.id]?.phase))
  if (!active.length) return null

  const cur = active[0]
  const p = progress[cur.id]
  const pct = p && p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0
  const doneCount = required.filter(
    (a) => a.installed || progress[a.id]?.phase === 'done' || progress[a.id]?.phase === 'skipped'
  ).length
  return {
    activeId: cur.id,
    activeName: cur.name,
    pct,
    detail: p?.detail,
    doneCount,
    totalCount: required.length,
    indeterminate: p?.phase === 'extracting' || pct === 0
  }
}
