import { useEffect, useRef } from 'react'
import type { AssistantState } from '@shared/types'
import { levels } from '../api'

interface Props {
  state: AssistantState
  size?: number
  accent: string
  /** when true the orb renders on a lighter pixel grid for the mini floating HUD */
  compact?: boolean
}

type RGB = [number, number, number]

const hexToRgb = (hex: string): RGB => {
  const clean = (hex || '#38d6ff').replace('#', '').trim()
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0').slice(0, 6)
  const n = parseInt(full, 16)
  if (Number.isNaN(n)) return [56, 214, 255]
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t
]

const rgba = (c: RGB, a: number) =>
  `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.max(0, Math.min(1, a)).toFixed(3)})`

const TAU = Math.PI * 2

interface Mood {
  color: RGB
  spin: number
  energy: number
  core: number
}

function moodFor(state: AssistantState, accent: RGB): Mood {
  const warm: RGB = [255, 196, 92]
  const ice: RGB = [235, 248, 255]
  const red: RGB = [255, 77, 109]
  switch (state) {
    case 'wake':
    case 'listening':
      return { color: mix(accent, ice, 0.28), spin: 1.5, energy: 1.0, core: 1.12 }
    case 'transcribing':
      return { color: mix(accent, ice, 0.45), spin: 2.8, energy: 0.78, core: 1.0 }
    case 'thinking':
      return { color: mix(accent, ice, 0.2), spin: 3.6, energy: 0.85, core: 0.96 }
    case 'speaking':
      return { color: mix(accent, warm, 0.35), spin: 1.25, energy: 1.0, core: 1.15 }
    case 'error':
      return { color: red, spin: 0.45, energy: 0.35, core: 0.84 }
    default:
      return { color: accent, spin: 0.38, energy: 0.28, core: 0.88 }
  }
}

/**
 * Pixel-art / dot-matrix holographic reactor core.
 * Renders onto a crisp quantized logical pixel grid (imageSmoothingEnabled = false)
 * inspired by sci-fi telemetry HUDs and animated ASCII/pixel matrices.
 */
export function Orb({ state, size = 320, accent, compact }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef(state)
  const accentRef = useRef(accent)
  stateRef.current = state
  accentRef.current = accent

  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')!
    const cell = compact ? 3 : size < 140 ? 2 : 3
    const grid = Math.max(40, Math.floor(size / cell))
    canvas.width = grid
    canvas.height = grid
    ctx.imageSmoothingEnabled = false

    const S = {
      color: hexToRgb(accentRef.current) as RGB,
      spin: 0.38,
      energy: 0.28,
      core: 0.88,
      lvl: 0,
      phase: [0, 0, 0, 0],
      t: 0,
      bars: new Float32Array(48),
      pulse: 0,
      lastState: stateRef.current
    }

    const nodes = Array.from({ length: compact ? 10 : 20 }, (_, i) => ({
      a: (i / (compact ? 10 : 20)) * TAU + Math.random() * 0.4,
      r: 0.34 + (i % 4) * 0.13,
      s: (0.22 + (i % 5) * 0.12) * (i % 2 ? 1 : -1)
    }))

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
        const x = cx + Math.cos(a) * radius
        const y = cy + Math.sin(a) * radius
        px(x, y, color, thick, thick)
      }
    }

    let raf = 0
    let last = performance.now()

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame)
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      S.t += dt

      const st = stateRef.current
      const target = moodFor(st, hexToRgb(accentRef.current))
      const k = 1 - Math.pow(0.002, dt)
      S.color = mix(S.color, target.color, k)
      S.spin += (target.spin - S.spin) * k
      S.energy += (target.energy - S.energy) * k
      S.core += (target.core - S.core) * k
      if (st !== S.lastState) {
        S.pulse = 1
        S.lastState = st
      }
      S.pulse = Math.max(0, S.pulse - dt * 1.5)

      const raw = st === 'speaking' ? levels.tts : st === 'listening' || st === 'wake' ? levels.mic : 0
      S.lvl += (raw - S.lvl) * (1 - Math.pow(0.0004, dt))
      const lvl = S.lvl
      const breath = 0.5 + 0.5 * Math.sin(S.t * 1.6)

      const c = S.color
      const white: RGB = [240, 250, 255]
      const cx = (grid - 1) / 2
      const cy = (grid - 1) / 2
      const R = grid * 0.47

      ctx.clearRect(0, 0, grid, grid)

      // 1. Subtle background dot-matrix grid inside the circular field
      if (!compact) {
        const step = 4
        for (let y = 2; y < grid - 2; y += step) {
          for (let x = 2; x < grid - 2; x += step) {
            const dx = x - cx
            const dy = y - cy
            const dist = Math.hypot(dx, dy) / R
            if (dist < 0.96) {
              const alpha = (1 - dist * 0.82) * (0.09 + 0.08 * S.energy + lvl * 0.1)
              px(x, y, rgba(c, alpha))
            }
          }
        }
      }

      // 2. Outer calibrated ruler ring with stepped ticks (Ref 1 HUD)
      S.phase[0] += dt * S.spin * 0.14
      const tickCount = compact ? 36 : 72
      for (let i = 0; i < tickCount; i++) {
        const a = (i / tickCount) * TAU + S.phase[0]
        const major = i % 6 === 0
        const rOuter = R * 0.96
        const rInner = major ? R * 0.87 : R * 0.92
        const col = rgba(c, major ? 0.68 : 0.24)
        const x1 = cx + Math.cos(a) * rOuter
        const y1 = cy + Math.sin(a) * rOuter
        px(x1, y1, col)
        if (major) {
          const x2 = cx + Math.cos(a) * rInner
          const y2 = cy + Math.sin(a) * rInner
          px((x1 + x2) / 2, (y1 + y2) / 2, col)
          px(x2, y2, rgba(c, 0.45))
        }
      }

      // 3. Segmented counter-rotating pixel orbital rings
      const rings: [number, number, number, number, number][] = [
        [0.82, 0.48, 4, 0.72, 1],
        [0.71, -0.78, 6, 0.52, 1],
        [0.48, 1.15, 3, 0.76, 1]
      ]
      rings.forEach(([rr, sp, segs, al, thick], idx) => {
        S.phase[idx + 1] += dt * sp * S.spin
        const seg = TAU / segs
        const gap = 0.42
        const radius = R * rr * (1 + lvl * 0.03)
        for (let i = 0; i < segs; i++) {
          const a0 = S.phase[idx + 1] + i * seg + gap / 2
          const a1 = S.phase[idx + 1] + (i + 1) * seg - gap / 2
          const pulseA = 0.5 + 0.5 * Math.sin(S.t * 2.2 + i * 1.4 + idx)
          const alpha = al * (0.45 + 0.55 * pulseA) * (0.62 + 0.38 * S.energy + lvl * 0.35)
          drawPixelArc(cx, cy, radius, a0, a1, rgba(c, alpha), 1, thick)
        }
      })

      // 4. Quantized radial spectrum bars
      const n = S.bars.length
      for (let i = 0; i < n; i++) {
        const a = (i / n) * TAU - S.phase[0] * 0.6
        const wave = 0.5 + 0.5 * Math.sin(S.t * 3.4 + i * 0.65) * Math.cos(S.t * 1.9 + i * 0.3)
        const base = 0.08 + 0.06 * Math.sin(S.t * 1.3 + i * 0.5)
        const want = base + (0.06 + 0.65 * lvl) * wave * (0.42 + S.energy)
        S.bars[i] += (want - S.bars[i]) * (1 - Math.pow(0.001, dt))

        const rStart = R * 0.54
        const segs = Math.max(1, Math.round(S.bars[i] * (compact ? 5 : 9)))
        for (let s = 0; s < segs; s++) {
          const r = rStart + s * 1.45
          if (r > R * 0.86) break
          const intensity = 0.25 + (s / Math.max(1, segs)) * 0.72
          const col = s === segs - 1 && S.bars[i] > 0.32 ? mix(c, white, 0.55) : c
          px(cx + Math.cos(a) * r, cy + Math.sin(a) * r, rgba(col, intensity))
        }
      }

      // 5. Orbiting pixel telemetry nodes
      for (const p of nodes) {
        p.a += dt * p.s * (0.45 + S.spin * 0.55)
        const nx = cx + Math.cos(p.a) * R * p.r
        const ny = cy + Math.sin(p.a) * R * p.r
        px(nx, ny, rgba(mix(c, white, 0.45), 0.88))
        if (!compact) {
          px(nx + 1, ny, rgba(c, 0.24))
          px(nx - 1, ny, rgba(c, 0.24))
        }
      }

      // 6. Central dithered pixel reactor core (Bayer-like ordered dither)
      const coreR = R * 0.28 * S.core * (1 + 0.08 * breath + lvl * 0.26 + S.pulse * 0.14)
      const bound = Math.ceil(coreR * 1.45)
      const bayer = [
        [0, 8, 2, 10],
        [12, 4, 14, 6],
        [3, 11, 1, 9],
        [15, 7, 13, 5]
      ]
      for (let dy = -bound; dy <= bound; dy++) {
        for (let dx = -bound; dx <= bound; dx++) {
          const dist = Math.hypot(dx, dy) / coreR
          if (dist > 1.35) continue
          const x = Math.round(cx + dx)
          const y = Math.round(cy + dy)
          const threshold = (bayer[((y % 4) + 4) % 4][((x % 4) + 4) % 4] + 0.5) / 16
          const density = Math.max(0, 1.25 - dist)
          if (dist < 0.36) {
            px(x, y, rgba(mix(c, white, 0.82), 0.98))
          } else if (dist < 0.72) {
            const bright = density > threshold * 0.7 ? 0.52 : 0.15
            px(x, y, rgba(mix(c, white, bright), 0.88))
          } else if (density > threshold * 0.95) {
            px(x, y, rgba(c, 0.65 * density))
          }
        }
      }

      // 7. Crisp crosshair reticle through the core (pixel precision)
      if (!compact) {
        const retOuter = Math.round(coreR * 1.45)
        const retInner = Math.round(coreR * 1.08)
        for (let d = retInner; d <= retOuter; d++) {
          const col = rgba(mix(c, white, 0.35), 0.55)
          px(cx + d, cy, col)
          px(cx - d, cy, col)
          px(cx, cy + d, col)
          px(cx, cy - d, col)
        }
      }

      // 8. Expanding state-change shockwave ring
      if (S.pulse > 0.02) {
        const pr = coreR * 1.1 + (1 - S.pulse) * R * 0.62
        drawPixelArc(cx, cy, pr, 0, TAU, rgba(mix(c, white, 0.5), S.pulse * 0.7), 0.8)
      }
    }

    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [size, compact])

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
