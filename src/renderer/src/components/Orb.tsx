import { useEffect, useRef } from 'react'
import type { AssistantState, OrbStyle } from '@shared/types'
import { levels } from '../api'
import { parseHex } from '../theme'

interface Props {
  state: AssistantState
  size?: number
  accent: string
  variant?: OrbStyle
  /** when true the orb renders on a lighter pixel grid for the mini floating HUD */
  compact?: boolean
}

type RGB = [number, number, number]

const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t
]

const rgba = (c: RGB, a: number) =>
  `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.max(0, Math.min(1, a)).toFixed(3)})`

const TAU = Math.PI * 2

// 4x4 Bayer matrix for authentic pixel-art ordered dithering
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5]
]

interface Mood {
  color: RGB
  spin: number
  energy: number
  core: number
}

function moodFor(state: AssistantState, accent: RGB): Mood {
  const warm: RGB = [255, 200, 100]
  const ice: RGB = [235, 248, 255]
  const red: RGB = [255, 77, 109]
  switch (state) {
    case 'wake':
    case 'listening':
      return { color: mix(accent, ice, 0.22), spin: 1.55, energy: 1.0, core: 1.1 }
    case 'transcribing':
      return { color: mix(accent, ice, 0.38), spin: 2.7, energy: 0.82, core: 1.02 }
    case 'thinking':
      return { color: mix(accent, ice, 0.16), spin: 3.5, energy: 0.9, core: 0.98 }
    case 'speaking':
      return { color: mix(accent, warm, 0.3), spin: 1.35, energy: 1.0, core: 1.14 }
    case 'error':
      return { color: red, spin: 0.45, energy: 0.35, core: 0.86 }
    default:
      return { color: accent, spin: 0.42, energy: 0.34, core: 0.94 }
  }
}

interface Vec3 {
  x: number
  y: number
  z: number
}

function rotX(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a)
  const s = Math.sin(a)
  return { x: v.x, y: v.y * c - v.z * s, z: v.y * s + v.z * c }
}

function rotY(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a)
  const s = Math.sin(a)
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c }
}

function rotZ(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a)
  const s = Math.sin(a)
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c, z: v.z }
}

interface DrawDot {
  x: number
  y: number
  z: number
  r: number
  g: number
  b: number
  a: number
  size: number
  sparkle?: boolean
}

export function Orb({ state, size = 340, accent, variant = 'holo', compact }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef(state)
  const accentRef = useRef(accent)
  const redrawRef = useRef<(() => void) | null>(null)
  stateRef.current = state
  accentRef.current = accent

  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')!
    const isRadar = variant === 'radar'
    const cell = compact ? 3 : 2
    const grid = Math.max(44, Math.floor(size / cell))
    canvas.width = grid
    canvas.height = grid
    ctx.imageSmoothingEnabled = false

    const px = (x: number, y: number, color: string, w = 1, h = 1) => {
      const ix = Math.round(x)
      const iy = Math.round(y)
      if (ix < 0 || iy < 0 || ix >= grid || iy >= grid) return
      ctx.fillStyle = color
      ctx.fillRect(ix, iy, w, h)
    }

    const drawPixelArc = (
      cx: number,
      cy: number,
      radius: number,
      a0: number,
      a1: number,
      color: string,
      stepScale = 1,
      thick = 1
    ) => {
      const steps = Math.max(8, Math.ceil(Math.abs(a1 - a0) * radius * 1.35 * stepScale))
      for (let i = 0; i <= steps; i++) {
        const a = a0 + ((a1 - a0) * i) / steps
        px(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, color, thick, thick)
      }
    }

    let lastAccentStr = accentRef.current
    let accentRgb: RGB = parseHex(lastAccentStr)
    const S = {
      color: accentRgb as RGB,
      spin: 0.42,
      energy: 0.34,
      core: 0.94,
      lvl: 0,
      t: 0,
      rot: [0, 0, 0, 0, 0, 0],
      bars: new Float32Array(isRadar ? (compact ? 36 : 72) : 56),
      peaks: new Float32Array(isRadar ? (compact ? 36 : 72) : 0),
      pulse: 0,
      lastState: stateRef.current
    }

    // --- Radar (2D) state ---
    const radarNodes = Array.from({ length: compact ? 12 : 28 }, (_, i) => ({
      a: (i / (compact ? 12 : 28)) * TAU + Math.random() * 0.35,
      r: 0.32 + (i % 6) * 0.105,
      s: (0.24 + (i % 5) * 0.14) * (i % 2 ? 1 : -1),
      bright: i % 3 === 0
    }))

    // --- Holo (3D) state ---
    const shellCount = compact ? 42 : 96
    const shellPts: Vec3[] = []
    const golden = Math.PI * (3 - Math.sqrt(5))
    for (let i = 0; i < shellCount; i++) {
      const y = 1 - (i / (shellCount - 1)) * 2
      const rad = Math.sqrt(Math.max(0, 1 - y * y))
      const theta = golden * i
      shellPts.push({ x: Math.cos(theta) * rad, y, z: Math.sin(theta) * rad })
    }

    const particleCount = compact ? 14 : 34
    const particles3d = Array.from({ length: particleCount }, (_, i) => ({
      a: (i / particleCount) * TAU + Math.random() * 0.5,
      r: 0.54 + (i % 5) * 0.095,
      speed: (0.28 + (i % 6) * 0.1) * (i % 2 ? 1 : -1),
      tiltX: (((i * 37) % 100) / 100) * 1.4 - 0.7,
      tiltZ: (((i * 53) % 100) / 100) * 1.4 - 0.7,
      bright: i % 3 === 0
    }))

    const gyroRings = [
      { r: 0.92, tiltX: 0.32, tiltY: 0.18, speed: 0.22, segs: 6, gap: 0.24, ticks: true, alpha: 0.72 },
      { r: 0.8, tiltX: 1.05, tiltY: -0.35, speed: -0.52, segs: 4, gap: 0.36, ticks: false, alpha: 0.78 },
      { r: 0.69, tiltX: -0.88, tiltY: 0.58, speed: 0.68, segs: 5, gap: 0.3, ticks: false, alpha: 0.82 },
      { r: 0.57, tiltX: 0.62, tiltY: 1.12, speed: -0.92, segs: 3, gap: 0.42, ticks: false, alpha: 0.88 },
      { r: 0.45, tiltX: -1.18, tiltY: -0.75, speed: 1.25, segs: 4, gap: 0.32, ticks: false, alpha: 0.94 }
    ]

    let raf = 0
    let last = performance.now()
    const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

    const frame = (now: number) => {
      raf = 0
      if (!reducedMotion && !document.hidden) raf = requestAnimationFrame(frame)
      const dt = reducedMotion ? 0.016 : Math.min(0.05, (now - last) / 1000)
      last = now
      S.t += dt

      if (accentRef.current !== lastAccentStr) {
        lastAccentStr = accentRef.current
        accentRgb = parseHex(lastAccentStr)
      }
      const st = stateRef.current
      const target = moodFor(st, accentRgb)
      if (reducedMotion) {
        S.color = target.color
        S.spin = target.spin
        S.energy = target.energy
        S.core = target.core
      } else {
        const k = 1 - Math.pow(0.002, dt)
        S.color = mix(S.color, target.color, k)
        S.spin += (target.spin - S.spin) * k
        S.energy += (target.energy - S.energy) * k
        S.core += (target.core - S.core) * k
      }
      if (st !== S.lastState) {
        S.pulse = 1
        S.lastState = st
      }
      S.pulse = Math.max(0, S.pulse - dt * 1.45)

      const raw = st === 'speaking' ? levels.tts : st === 'listening' || st === 'wake' ? levels.mic : 0
      S.lvl += (raw - S.lvl) * (1 - Math.pow(0.0004, dt))
      const lvl = S.lvl
      const breath = 0.5 + 0.5 * Math.sin(S.t * 1.7)

      const c = S.color
      const white: RGB = [245, 252, 255]
      const cx = (grid - 1) / 2
      const cy = (grid - 1) / 2

      ctx.clearRect(0, 0, grid, grid)

      // ================================================================ 2D RADAR STYLE (HIGH-DETAIL PIXEL HUD)
      if (isRadar) {
        const R = grid * 0.475
        const deep: RGB = [c[0] * 0.28, c[1] * 0.28, c[2] * 0.28]
        const sweepAngle = (S.t * (0.55 + S.spin * 0.35)) % TAU

        const angleDiff = (a: number, b: number) => {
          let d = ((a - b) % TAU + TAU) % TAU
          if (d > Math.PI) d -= TAU
          return d
        }

        // 1. Subtle polar dot-matrix & 8 faint radial guide axes
        if (!compact) {
          const step = 4
          for (let y = 3; y < grid - 3; y += step) {
            for (let x = 3; x < grid - 3; x += step) {
              const dist = Math.hypot(x - cx, y - cy) / R
              if (dist < 0.96 && dist > 0.24) {
                const a = Math.atan2(y - cy, x - cx)
                const sw = Math.max(0, 1 - Math.abs(angleDiff(a, sweepAngle)) / 0.55)
                const alpha = (1 - dist * 0.78) * (0.06 + 0.06 * S.energy + sw * 0.16 + lvl * 0.08)
                px(x, y, rgba(c, alpha))
              }
            }
          }

          // 8 delicate dashed radial axes
          for (let k = 0; k < 8; k++) {
            const a = (k / 8) * TAU + S.rot[0] * 0.25
            const major = k % 2 === 0
            for (let r = R * 0.32; r < R * 0.92; r += major ? 3 : 5) {
              px(cx + Math.cos(a) * r, cy + Math.sin(a) * r, rgba(c, major ? 0.18 : 0.1))
            }
          }
        }

        // 2. Outer calibrated 120-tick precision ruler + cardinal sector brackets
        S.rot[0] += dt * S.spin * 0.12
        const tickCount = compact ? 48 : 120
        for (let i = 0; i < tickCount; i++) {
          const a = (i / tickCount) * TAU + S.rot[0]
          const cardinal = i % (tickCount / 4) === 0
          const major = i % 10 === 0
          const mid = i % 5 === 0
          const sw = Math.max(0, 1 - Math.abs(angleDiff(a, sweepAngle)) / 0.45)

          const rOuter = R * 0.98
          const rInner = cardinal ? R * 0.87 : major ? R * 0.9 : mid ? R * 0.93 : R * 0.955
          const col = cardinal
            ? mix(c, white, 0.45 + sw * 0.35)
            : major
              ? mix(c, white, sw * 0.4)
              : c
          const baseAlpha = cardinal ? 0.85 : major ? 0.62 : mid ? 0.36 : 0.2
          const steps = Math.max(1, Math.round(rOuter - rInner))
          for (let s = 0; s <= steps; s++) {
            const r = rInner + ((rOuter - rInner) * s) / steps
            px(cx + Math.cos(a) * r, cy + Math.sin(a) * r, rgba(col, baseAlpha + sw * 0.25))
          }
        }

        // Faint dashed reference circles
        if (!compact) {
          for (const rr of [0.89, 0.66, 0.43]) {
            const rad = R * rr
            const pts = Math.round(rad * 2.2)
            for (let i = 0; i < pts; i += 3) {
              const a = (i / pts) * TAU - S.rot[0] * 0.4
              px(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad, rgba(c, 0.16))
            }
          }
        }

        // 3. Five multi-layered counter-rotating tactical rings with data packets & node caps
        const rings2d: {
          rr: number
          sp: number
          segs: number
          gap: number
          al: number
          thick: number
          double?: boolean
          dashed?: boolean
          caps?: boolean
        }[] = [
          { rr: 0.85, sp: 0.34, segs: 4, gap: 0.38, al: 0.72, thick: 1, double: true, caps: true },
          { rr: 0.77, sp: -0.62, segs: 8, gap: 0.28, al: 0.54, thick: 1, dashed: true },
          { rr: 0.61, sp: 0.78, segs: 3, gap: 0.46, al: 0.84, thick: compact ? 1 : 2, caps: true },
          { rr: 0.51, sp: -1.05, segs: 6, gap: 0.34, al: 0.66, thick: 1, dashed: true },
          { rr: 0.37, sp: 1.32, segs: 4, gap: 0.42, al: 0.88, thick: 1, caps: true }
        ]

        rings2d.forEach((ring, idx) => {
          if (compact && (idx === 1 || idx === 3)) return
          S.rot[idx + 1] += dt * ring.sp * S.spin
          const seg = TAU / ring.segs
          const radius = R * ring.rr * (1 + lvl * 0.025 + Math.sin(S.t * 1.6 + idx) * 0.006)

          for (let i = 0; i < ring.segs; i++) {
            const a0 = S.rot[idx + 1] + i * seg + ring.gap / 2
            const a1 = S.rot[idx + 1] + (i + 1) * seg - ring.gap / 2
            const pulseFrac = (S.t * (0.65 + S.spin * 0.25) + idx * 0.27 + i * 0.19) % 1
            const steps = Math.max(12, Math.ceil(Math.abs(a1 - a0) * radius * 1.45))

            for (let s = 0; s <= steps; s++) {
              if (ring.dashed && s % 3 === 2) continue
              const frac = s / steps
              const a = a0 + (a1 - a0) * frac
              const distPulse = Math.abs(frac - pulseFrac)
              const spark = distPulse < 0.09 ? 1 - distPulse / 0.09 : 0
              const sw = Math.max(0, 1 - Math.abs(angleDiff(a, sweepAngle)) / 0.5)
              const alpha =
                ring.al *
                (0.5 + 0.35 * Math.sin(S.t * 2 + i + idx) + sw * 0.25) *
                (0.66 + 0.34 * S.energy + lvl * 0.3)
              const col = spark > 0.35 ? mix(c, white, spark * 0.82) : mix(deep, c, 0.45 + alpha * 0.55)
              px(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, rgba(col, alpha), ring.thick, ring.thick)
              if (ring.double && !compact && s % 2 === 0) {
                px(cx + Math.cos(a) * (radius - 2.2), cy + Math.sin(a) * (radius - 2.2), rgba(c, alpha * 0.42))
              }
            }

            // Crisp bright terminal nodes at both ends of major arcs
            if (ring.caps && !compact) {
              const capCol = rgba(mix(c, white, 0.72), 0.92)
              px(cx + Math.cos(a0) * radius, cy + Math.sin(a0) * radius, capCol, 2, 2)
              px(cx + Math.cos(a1) * radius, cy + Math.sin(a1) * radius, capCol, 2, 2)
            }
          }
        })

        // 4. Segmented radial audio spectrum with peak-hold pixels
        const n = S.bars.length
        for (let i = 0; i < n; i++) {
          const a = (i / n) * TAU - S.rot[0] * 0.5
          const wave = 0.5 + 0.5 * Math.sin(S.t * 3.5 + i * 0.52) * Math.cos(S.t * 2.0 + i * 0.27)
          const base = 0.08 + 0.06 * Math.sin(S.t * 1.4 + i * 0.45)
          const want = base + (0.07 + 0.72 * lvl) * wave * (0.42 + S.energy)
          S.bars[i] += (want - S.bars[i]) * (1 - Math.pow(0.001, dt))
          S.peaks[i] = Math.max(S.bars[i], S.peaks[i] - dt * 0.42)

          const rStart = R * 0.56
          const maxBlocks = compact ? 4 : 9
          const blocks = Math.max(1, Math.round(S.bars[i] * maxBlocks))
          for (let b = 0; b < blocks; b++) {
            const r = rStart + b * 2.1
            if (r > R * 0.84) break
            const intensity = 0.24 + (b / maxBlocks) * 0.74
            const col = b >= blocks - 1 && S.bars[i] > 0.34 ? mix(c, white, 0.55) : c
            px(cx + Math.cos(a) * r, cy + Math.sin(a) * r, rgba(col, intensity))
          }

          // Peak-hold floating pixel
          if (!compact && S.peaks[i] > 0.18) {
            const pr = rStart + Math.min(maxBlocks, Math.round(S.peaks[i] * maxBlocks)) * 2.1 + 1.4
            if (pr < R * 0.86) {
              px(cx + Math.cos(a) * pr, cy + Math.sin(a) * pr, rgba(mix(c, white, 0.8), 0.78))
            }
          }
        }

        // 5. Orbiting telemetry satellites with fading pixel trails
        for (const p of radarNodes) {
          p.a += dt * p.s * (0.45 + S.spin * 0.55)
          const rad = R * p.r
          const nx = cx + Math.cos(p.a) * rad
          const ny = cy + Math.sin(p.a) * rad

          // Short fading tail
          if (!compact) {
            const dir = p.s > 0 ? -1 : 1
            for (let t = 1; t <= 3; t++) {
              const ta = p.a + dir * t * 0.055
              px(cx + Math.cos(ta) * rad, cy + Math.sin(ta) * rad, rgba(c, 0.42 - t * 0.11))
            }
          }

          const headCol = rgba(p.bright ? mix(c, white, 0.75) : mix(c, white, 0.35), 0.94)
          px(nx, ny, headCol)
          if (p.bright && !compact) {
            const halo = rgba(c, 0.32)
            px(nx + 1, ny, halo)
            px(nx - 1, ny, halo)
            px(nx, ny + 1, halo)
            px(nx, ny - 1, halo)
          }
        }

        // 6. Multi-layered pixel-art 2D reactor core (concentric dithered rings + faceted inner core)
        const coreR = R * 0.26 * S.core * (1 + 0.06 * breath + lvl * 0.24 + S.pulse * 0.14)
        const bound = Math.ceil(coreR * 1.5)
        for (let dy = -bound; dy <= bound; dy++) {
          for (let dx = -bound; dx <= bound; dx++) {
            const dist = Math.hypot(dx, dy) / coreR
            if (dist > 1.45) continue
            const x = Math.round(cx + dx)
            const y = Math.round(cy + dy)
            const threshold = (BAYER[((y % 4) + 4) % 4][((x % 4) + 4) % 4] + 0.5) / 16
            const angle = Math.atan2(dy, dx)
            // Subtle rotating 6-petal energy interference pattern inside the core
            const petal = 0.5 + 0.5 * Math.cos(angle * 6 + S.t * 1.8 * S.spin)

            if (dist < 0.24) {
              // White-hot pixel nucleus
              px(x, y, rgba(mix(c, white, 0.92), 0.98))
            } else if (dist < 0.46) {
              // Faceted inner energy ring
              const hi = 0.48 + petal * 0.32 > threshold ? 0.65 : 0.25
              px(x, y, rgba(mix(c, white, hi), 0.94))
            } else if (dist < 0.62) {
              // Dark structural containment gap with glowing radial bridges
              if (petal > 0.72) {
                px(x, y, rgba(mix(c, white, 0.35), 0.82))
              } else if (threshold < 0.25) {
                px(x, y, rgba(deep, 0.7))
              }
            } else if (dist < 0.92) {
              // Outer dithered containment shell
              const density = Math.max(0, 1.05 - (dist - 0.62) / 0.35)
              if (density * (0.7 + petal * 0.35) > threshold * 0.85) {
                px(x, y, rgba(mix(c, white, density * 0.3), 0.86))
              }
            } else {
              // Outer pixelated corona
              const fade = Math.max(0, 1 - (dist - 0.92) / 0.53)
              if (fade * (0.72 + lvl * 0.35 + S.pulse * 0.3) > threshold) {
                px(x, y, rgba(c, fade * 0.58))
              }
            }
          }
        }

        // Crisp inner containment ring + precision segmented 4-way crosshair
        drawPixelArc(cx, cy, coreR * 0.94, 0, TAU, rgba(mix(c, white, 0.5), 0.52), 0.9)
        if (!compact) {
          const ret1 = Math.round(coreR * 1.06)
          const ret2 = Math.round(coreR * 1.38)
          const ret3 = Math.round(coreR * 1.54)
          for (let d = ret1; d <= ret2; d++) {
            const col = rgba(mix(c, white, 0.48), 0.7)
            px(cx + d, cy, col)
            px(cx - d, cy, col)
            px(cx, cy + d, col)
            px(cx, cy - d, col)
          }
          const tip = rgba(mix(c, white, 0.75), 0.85)
          px(cx + ret3, cy, tip)
          px(cx - ret3, cy, tip)
          px(cx, cy + ret3, tip)
          px(cx, cy - ret3, tip)
        }

        if (S.pulse > 0.02) {
          const pr = coreR * 1.1 + (1 - S.pulse) * R * 0.68
          drawPixelArc(cx, cy, pr, 0, TAU, rgba(mix(c, white, 0.6), S.pulse * 0.75), 0.85)
        }
        return
      }

      // ================================================================ 3D HOLO CORE STYLE
      const deep: RGB = [c[0] * 0.24, c[1] * 0.24, c[2] * 0.24]
      const R = grid * 0.44
      const fov = 2.85

      const project = (v: Vec3) => {
        const scale = fov / (fov - v.z)
        return {
          sx: cx + v.x * R * scale,
          sy: cy + v.y * R * scale,
          scale,
          depth: (v.z + 1.1) / 2.2
        }
      }

      const backDots: DrawDot[] = []
      const frontDots: DrawDot[] = []
      const pushDot = (dot: DrawDot) => {
        if (dot.z < 0) backDots.push(dot)
        else frontDots.push(dot)
      }

      if (!compact) {
        const auraR = R * (0.62 + 0.08 * breath + lvl * 0.14)
        const step = 3
        for (let y = 4; y < grid - 4; y += step) {
          for (let x = 4; x < grid - 4; x += step) {
            const dist = Math.hypot(x - cx, y - cy) / auraR
            if (dist < 1) {
              const falloff = (1 - dist) * (1 - dist)
              const b = (BAYER[(y >> 1) & 3][(x >> 1) & 3] + 0.5) / 16
              if (falloff * (0.65 + S.energy * 0.55) > b * 0.72) {
                px(x, y, rgba(c, falloff * (0.22 + lvl * 0.22)))
              }
            }
          }
        }
      }

      gyroRings.forEach((ring, idx) => {
        if (compact && (idx === 1 || idx === 3)) return
        S.rot[idx] += dt * ring.speed * S.spin
        const segLen = TAU / ring.segs
        const rad = ring.r * (1 + lvl * 0.045 + Math.sin(S.t * 1.4 + idx) * 0.012)
        const samplesPerSeg = compact ? 18 : 34
        const wobbleX = ring.tiltX + Math.sin(S.t * 0.45 + idx * 1.3) * 0.16
        const wobbleY = ring.tiltY + Math.cos(S.t * 0.38 + idx * 1.7) * 0.16

        for (let s = 0; s < ring.segs; s++) {
          const a0 = S.rot[idx] + s * segLen + ring.gap / 2
          const a1 = S.rot[idx] + (s + 1) * segLen - ring.gap / 2
          const pulsePos = (S.t * (0.7 + S.spin * 0.3) + idx * 0.31 + s * 0.23) % 1

          for (let i = 0; i <= samplesPerSeg; i++) {
            const frac = i / samplesPerSeg
            const a = a0 + (a1 - a0) * frac
            let v: Vec3 = { x: Math.cos(a) * rad, y: Math.sin(a) * rad, z: 0 }
            v = rotX(v, wobbleX)
            v = rotY(v, wobbleY)
            const p = project(v)

            if (p.depth < 0.38 && i % 2 === 1) continue

            const distToPulse = Math.abs(frac - pulsePos)
            const spark = distToPulse < 0.08 ? 1 - distToPulse / 0.08 : 0
            const shade = Math.max(0.18, Math.min(1, p.depth * 0.92 + 0.15))
            const col = spark > 0.35 && p.depth > 0.45 ? mix(c, white, spark * 0.78) : mix(deep, c, shade)
            const alpha = ring.alpha * (0.28 + 0.72 * shade) * (0.68 + 0.32 * S.energy + lvl * 0.3)

            pushDot({
              x: p.sx,
              y: p.sy,
              z: v.z,
              r: col[0],
              g: col[1],
              b: col[2],
              a: alpha,
              size: spark > 0.65 && p.depth > 0.6 ? 2 : 1,
              sparkle: spark > 0.82 && p.depth > 0.65
            })
          }
        }

        if (ring.ticks && !compact) {
          const tickN = 48
          for (let i = 0; i < tickN; i++) {
            const a = (i / tickN) * TAU + S.rot[idx] * 0.5
            const major = i % 4 === 0
            const r1 = rad * 1.03
            const r2 = rad * (major ? 1.1 : 1.06)
            for (const rr of major ? [r1, (r1 + r2) / 2, r2] : [r1]) {
              let v: Vec3 = { x: Math.cos(a) * rr, y: Math.sin(a) * rr, z: 0 }
              v = rotX(v, wobbleX)
              v = rotY(v, wobbleY)
              const p = project(v)
              const shade = Math.max(0.15, Math.min(1, p.depth))
              pushDot({
                x: p.sx,
                y: p.sy,
                z: v.z,
                r: c[0],
                g: c[1],
                b: c[2],
                a: (major ? 0.62 : 0.25) * shade,
                size: 1
              })
            }
          }
        }
      })

      const barN = S.bars.length
      const eqTiltX = 0.72 + Math.sin(S.t * 0.5) * 0.12
      const eqTiltZ = Math.cos(S.t * 0.35) * 0.2
      for (let i = 0; i < barN; i++) {
        const a = (i / barN) * TAU - S.t * 0.32 * S.spin
        const wave = 0.5 + 0.5 * Math.sin(S.t * 3.6 + i * 0.55) * Math.cos(S.t * 2.1 + i * 0.28)
        const base = 0.09 + 0.07 * Math.sin(S.t * 1.5 + i * 0.42)
        const want = base + (0.08 + 0.72 * lvl) * wave * (0.45 + S.energy)
        S.bars[i] += (want - S.bars[i]) * (1 - Math.pow(0.001, dt))

        const segs = Math.max(1, Math.round(S.bars[i] * (compact ? 4 : 7)))
        for (let s = 0; s < segs; s++) {
          const rr = 0.42 + s * 0.055
          let v: Vec3 = { x: Math.cos(a) * rr, y: Math.sin(a) * rr, z: s % 2 ? 0.02 : -0.02 }
          v = rotX(v, eqTiltX)
          v = rotZ(v, eqTiltZ)
          const p = project(v)
          const shade = Math.max(0.2, Math.min(1, p.depth))
          const tip = s === segs - 1 && S.bars[i] > 0.28
          const col = tip ? mix(c, white, 0.65) : c
          pushDot({
            x: p.sx,
            y: p.sy,
            z: v.z,
            r: col[0],
            g: col[1],
            b: col[2],
            a: (0.28 + (s / Math.max(1, segs)) * 0.68) * shade,
            size: 1
          })
        }
      }

      const shellR = 0.38 * S.core * (1 + 0.06 * breath + lvl * 0.18)
      const shRotY = S.t * 0.55 * S.spin
      const shRotX = S.t * 0.28 * S.spin
      for (let i = 0; i < shellPts.length; i++) {
        let v = rotY(shellPts[i], shRotY)
        v = rotX(v, shRotX)
        v = { x: v.x * shellR, y: v.y * shellR, z: v.z * shellR }
        const p = project(v)
        const shade = Math.max(0.18, Math.min(1, p.depth))
        const col = p.depth > 0.72 ? mix(c, white, (p.depth - 0.72) * 1.8) : mix(deep, c, shade)
        pushDot({
          x: p.sx,
          y: p.sy,
          z: v.z,
          r: col[0],
          g: col[1],
          b: col[2],
          a: (0.3 + 0.7 * shade) * (0.75 + 0.25 * S.energy),
          size: 1
        })
      }

      for (const pt of particles3d) {
        pt.a += dt * pt.speed * (0.45 + S.spin * 0.6)
        let v: Vec3 = { x: Math.cos(pt.a) * pt.r, y: Math.sin(pt.a) * pt.r, z: 0 }
        v = rotX(v, pt.tiltX)
        v = rotZ(v, pt.tiltZ)
        const p = project(v)
        const shade = Math.max(0.2, Math.min(1, p.depth))
        const col = pt.bright && p.depth > 0.55 ? mix(c, white, 0.72) : c
        pushDot({
          x: p.sx,
          y: p.sy,
          z: v.z,
          r: col[0],
          g: col[1],
          b: col[2],
          a: 0.35 + 0.65 * shade,
          size: pt.bright && p.depth > 0.68 && !compact ? 2 : 1,
          sparkle: pt.bright && p.depth > 0.78 && !compact
        })
      }

      backDots.sort((a, b) => a.z - b.z)
      for (const d of backDots) {
        px(d.x, d.y, rgba([d.r, d.g, d.b], d.a), d.size, d.size)
      }

      const coreR = R * 0.27 * S.core * (1 + 0.06 * breath + lvl * 0.22 + S.pulse * 0.14)
      const bound = Math.ceil(coreR * 1.42)
      const lx = -0.42 + Math.sin(S.t * 0.9) * 0.12
      const ly = -0.48 + Math.cos(S.t * 0.7) * 0.1
      const lz = 0.76

      for (let dy = -bound; dy <= bound; dy++) {
        for (let dx = -bound; dx <= bound; dx++) {
          const nx = dx / coreR
          const ny = dy / coreR
          const r2 = nx * nx + ny * ny
          const x = Math.round(cx + dx)
          const y = Math.round(cy + dy)
          const bayer = (BAYER[((y % 4) + 4) % 4][((x % 4) + 4) % 4] + 0.5) / 16

          if (r2 <= 1) {
            const nz = Math.sqrt(1 - r2)
            const ndl = Math.max(0, nx * lx + ny * ly + nz * lz)
            const fresnel = Math.pow(1 - nz, 2.2)
            const energyPulse = 0.14 * Math.sin(S.t * 3.2 - Math.sqrt(r2) * 5.0)
            const lum = Math.min(1.15, 0.22 + ndl * 0.68 + fresnel * 0.42 + energyPulse + lvl * 0.2)

            const bands = 5
            const scaled = lum * bands
            const band = Math.floor(scaled) + (scaled - Math.floor(scaled) > bayer ? 1 : 0)
            const q = Math.max(0, Math.min(bands, band)) / bands

            let col: RGB
            if (q > 0.86) col = mix(c, white, 0.88)
            else if (q > 0.64) col = mix(c, white, 0.44)
            else if (q > 0.38) col = c
            else col = mix(deep, c, 0.42 + q)

            px(x, y, rgba(col, 0.96))
          } else {
            const dist = Math.sqrt(r2)
            if (dist < 1.38) {
              const fade = 1 - (dist - 1) / 0.38
              if (fade * (0.75 + lvl * 0.4 + S.pulse * 0.35) > bayer) {
                px(x, y, rgba(c, fade * 0.68))
              }
            }
          }
        }
      }

      frontDots.sort((a, b) => a.z - b.z)
      for (const d of frontDots) {
        const col = rgba([d.r, d.g, d.b], d.a)
        px(d.x, d.y, col, d.size, d.size)
        if (d.sparkle) {
          const dim = rgba([d.r, d.g, d.b], d.a * 0.45)
          px(d.x - 1, d.y, dim)
          px(d.x + d.size, d.y, dim)
          px(d.x, d.y - 1, dim)
          px(d.x, d.y + d.size, dim)
        }
      }

      if (S.pulse > 0.02) {
        const pr = (0.34 + (1 - S.pulse) * 0.62) * R
        const steps = 48
        for (let i = 0; i < steps; i++) {
          if (i % 2 === 1) continue
          const a = (i / steps) * TAU
          px(cx + Math.cos(a) * pr, cy + Math.sin(a) * pr, rgba(mix(c, white, 0.55), S.pulse * 0.78))
        }
      }
    }

    const onVis = () => {
      if (document.hidden) {
        if (raf) {
          cancelAnimationFrame(raf)
          raf = 0
        }
      } else if (!reducedMotion && !raf) {
        last = performance.now()
        raf = requestAnimationFrame(frame)
      }
    }
    document.addEventListener('visibilitychange', onVis)
    redrawRef.current = reducedMotion ? () => frame(performance.now()) : null
    if (reducedMotion) frame(performance.now())
    else if (!document.hidden) raf = requestAnimationFrame(frame)
    return () => {
      redrawRef.current = null
      document.removeEventListener('visibilitychange', onVis)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [size, compact, variant])

  useEffect(() => {
    redrawRef.current?.()
  }, [state, accent])

  return (
    <canvas
      ref={ref}
      style={{
        width: size,
        height: size,
        display: 'block',
        imageRendering: 'pixelated'
      }}
    />
  )
}
