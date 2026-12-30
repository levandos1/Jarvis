import { execFile } from 'child_process'

export interface VramSnapshot {
  totalMB: number
  usedMB: number
  freeMB: number
}

export type VramAction = 'none' | 'unload' | 'reload'

export interface VramPolicyOptions {
  /** Used ratio at or above which pressure starts counting toward unload. */
  highRatio?: number
  /** Free MB at or below which pressure counts (combined with usedRatio >= minHighRatio). */
  lowFreeMB?: number
  /** Minimum used ratio before lowFreeMB triggers unload (avoids unloading on tiny idle GPUs). */
  minHighRatio?: number
  /** Critical pressure that bypasses the manual reload grace window. */
  criticalRatio?: number
  criticalFreeMB?: number
  /** Consecutive high samples required before unloading (~10 s at 5 s polling). */
  unloadSamples?: number
  /** Consecutive comfortable samples required before auto-reloading (~15 s at 5 s polling). */
  reloadSamples?: number
  /** Maximum used ratio allowed when auto-reloading. */
  reloadMaxRatio?: number
  /** Extra headroom MB added on top of the measured F5 VRAM footprint when reloading. */
  reloadHeadroomMB?: number
  /** Grace window after an explicit manual reload before moderate VRAM pressure can unload again. */
  manualGraceMs?: number
  /** Initial estimate for F5-TTS VRAM usage before an unload measurement is recorded. */
  initialFootprintMB?: number
}

const DEFAULTS: Required<VramPolicyOptions> = {
  highRatio: 0.86,
  lowFreeMB: 1024,
  minHighRatio: 0.78,
  criticalRatio: 0.94,
  criticalFreeMB: 512,
  unloadSamples: 2,
  reloadSamples: 3,
  reloadMaxRatio: 0.58,
  reloadHeadroomMB: 1000,
  manualGraceMs: 60_000,
  initialFootprintMB: 2800
}

/** Pure VRAM hysteresis state machine: avoids flapping on brief spikes and learns F5's real VRAM footprint. */
export class VramGuardPolicy {
  private opts: Required<VramPolicyOptions>
  private highStreak = 0
  private lowStreak = 0
  private manualGraceUntil = 0
  f5FootprintMB: number

  constructor(opts: VramPolicyOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts }
    this.f5FootprintMB = this.opts.initialFootprintMB
  }

  grantManualGrace(now = Date.now()): void {
    this.manualGraceUntil = now + this.opts.manualGraceMs
    this.highStreak = 0
    this.lowStreak = 0
  }

  recordFreed(usedBeforeMB: number, usedAfterMB: number): void {
    const freed = Math.round(usedBeforeMB - usedAfterMB)
    if (freed >= 800 && freed <= 6000) {
      this.f5FootprintMB = Math.min(5000, Math.max(1500, freed))
    }
  }

  resetStreaks(): void {
    this.highStreak = 0
    this.lowStreak = 0
  }

  step(snap: VramSnapshot, state: { f5Loaded: boolean; paused: boolean }, now = Date.now()): VramAction {
    if (!snap || snap.totalMB <= 0) return 'none'
    const usedRatio = snap.usedMB / snap.totalMB

    if (!state.paused) {
      this.lowStreak = 0
      if (!state.f5Loaded) {
        this.highStreak = 0
        return 'none'
      }
      const inGrace = now < this.manualGraceUntil
      const critical = usedRatio >= this.opts.criticalRatio || snap.freeMB <= this.opts.criticalFreeMB
      const high = (usedRatio >= this.opts.highRatio || snap.freeMB <= this.opts.lowFreeMB) && usedRatio >= this.opts.minHighRatio
      if (critical || (!inGrace && high)) {
        this.highStreak++
        if (this.highStreak >= this.opts.unloadSamples) {
          this.highStreak = 0
          return 'unload'
        }
      } else {
        this.highStreak = 0
      }
      return 'none'
    }

    // paused === true: wait until VRAM is comfortably free before auto-reloading
    this.highStreak = 0
    const requiredFreeMB = Math.min(
      Math.max(3200, this.f5FootprintMB + this.opts.reloadHeadroomMB),
      snap.totalMB * this.opts.reloadMaxRatio
    )
    if (snap.freeMB >= requiredFreeMB && usedRatio <= this.opts.reloadMaxRatio) {
      this.lowStreak++
      if (this.lowStreak >= this.opts.reloadSamples) {
        this.lowStreak = 0
        return 'reload'
      }
    } else {
      this.lowStreak = 0
    }
    return 'none'
  }
}

/** Parse `nvidia-smi --query-gpu=memory.total,memory.used,memory.free --format=csv,noheader,nounits`. */
export function parseNvidiaSmiOutput(stdout: string): VramSnapshot | null {
  let best: VramSnapshot | null = null
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split(',').map((s) => Number(s.trim()))
    if (parts.length < 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) continue
    const [totalMB, usedMB, freeMB] = parts
    if (totalMB <= 0) continue
    if (!best || totalMB > best.totalMB) {
      best = { totalMB, usedMB, freeMB }
    }
  }
  return best
}

export function queryNvidiaVram(): Promise<{ snapshot: VramSnapshot | null; missing: boolean }> {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=memory.total,memory.used,memory.free', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 2500 },
      (err, stdout) => {
        if (err) {
          const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
          resolve({ snapshot: null, missing })
          return
        }
        resolve({ snapshot: parseNvidiaSmiOutput(String(stdout)), missing: false })
      }
    )
  })
}

export interface VramMonitorOpts {
  intervalMs?: number
  isEnabled(): boolean
  shouldPoll(): boolean
  getState(): { f5Loaded: boolean; paused: boolean }
  onAction(action: 'unload' | 'reload', snap: VramSnapshot): void | Promise<void>
}

/** Polls NVIDIA VRAM only when F5-TTS is loaded/starting or paused for VRAM (zero overhead otherwise). */
export class VramMonitor {
  readonly policy: VramGuardPolicy
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private unsupported = false
  private lastSnapshot: VramSnapshot | null = null
  private intervalMs: number

  constructor(private opts: VramMonitorOpts, policyOpts?: VramPolicyOptions) {
    this.policy = new VramGuardPolicy(policyOpts)
    this.intervalMs = opts.intervalMs ?? 5000
  }

  get latest(): VramSnapshot | null {
    return this.lastSnapshot
  }

  start(): void {
    if (this.timer || this.unsupported) return
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  sync(): void {
    if (this.opts.isEnabled() && !this.unsupported) this.start()
    else {
      this.stop()
      this.policy.resetStreaks()
    }
  }

  async sampleNow(): Promise<VramSnapshot | null> {
    if (this.unsupported) return null
    const res = await queryNvidiaVram()
    if (res.missing) {
      this.unsupported = true
      this.stop()
      return null
    }
    if (res.snapshot) this.lastSnapshot = res.snapshot
    return res.snapshot
  }

  private async tick(): Promise<void> {
    if (this.busy || this.unsupported || !this.opts.isEnabled() || !this.opts.shouldPoll()) return
    this.busy = true
    try {
      const snap = await this.sampleNow()
      if (!snap) return
      const action = this.policy.step(snap, this.opts.getState())
      if (action !== 'none') await this.opts.onAction(action, snap)
    } finally {
      this.busy = false
    }
  }
}
