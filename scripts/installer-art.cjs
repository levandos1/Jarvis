// Generates crisp dark pixel-tech HUD BMP artwork for NSIS (sidebar 164x314, header 150x57).
// Zero external dependencies (no Electron GPU, no ffmpeg):  node scripts/installer-art.cjs
const { mkdirSync, writeFileSync } = require('fs')
const { join } = require('path')

class Canvas24 {
  constructor(w, h, bg) {
    this.w = w
    this.h = h
    this.px = Buffer.alloc(w * h * 3)
    this.fillRect(0, 0, w, h, bg)
  }
  set(x, y, hex, a = 1) {
    x = Math.round(x)
    y = Math.round(y)
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return
    const i = (y * this.w + x) * 3
    const r = (hex >> 16) & 255
    const g = (hex >> 8) & 255
    const b = hex & 255
    if (a >= 1) {
      this.px[i] = r
      this.px[i + 1] = g
      this.px[i + 2] = b
    } else {
      this.px[i] = Math.round(this.px[i] * (1 - a) + r * a)
      this.px[i + 1] = Math.round(this.px[i + 1] * (1 - a) + g * a)
      this.px[i + 2] = Math.round(this.px[i + 2] * (1 - a) + b * a)
    }
  }
  fillRect(x, y, w, h, hex, a = 1) {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, hex, a)
    }
  }
  strokeRect(x, y, w, h, hex, a = 1) {
    this.fillRect(x, y, w, 1, hex, a)
    this.fillRect(x, y + h - 1, w, 1, hex, a)
    this.fillRect(x, y, 1, h, hex, a)
    this.fillRect(x + w - 1, y, 1, h, hex, a)
  }
  dashedRect(x, y, w, h, hex, dash = 4, gap = 3, a = 1) {
    for (let i = 0; i < w; i++) {
      if (i % (dash + gap) < dash) {
        this.set(x + i, y, hex, a)
        this.set(x + i, y + h - 1, hex, a)
      }
    }
    for (let i = 0; i < h; i++) {
      if (i % (dash + gap) < dash) {
        this.set(x, y + i, hex, a)
        this.set(x + w - 1, y + i, hex, a)
      }
    }
  }
  dotGrid(step, hex, a = 0.16) {
    for (let y = Math.floor(step / 2); y < this.h; y += step) {
      for (let x = Math.floor(step / 2); x < this.w; x += step) {
        this.set(x, y, hex, a)
      }
    }
  }
  glow(cx, cy, radius, hex, maxA = 0.25) {
    const r2 = radius * radius
    for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y++) {
      for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x++) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2
        if (d2 >= r2) continue
        const t = 1 - Math.sqrt(d2) / radius
        this.set(x, y, hex, maxA * t * t)
      }
    }
  }
  toBmp24() {
    const rowSize = Math.ceil((this.w * 3) / 4) * 4
    const pixelBytes = rowSize * this.h
    const headerSize = 54
    const buf = Buffer.alloc(headerSize + pixelBytes)
    buf.write('BM', 0)
    buf.writeUInt32LE(headerSize + pixelBytes, 2)
    buf.writeUInt32LE(headerSize, 10)
    buf.writeUInt32LE(40, 14)
    buf.writeInt32LE(this.w, 18)
    buf.writeInt32LE(this.h, 22)
    buf.writeUInt16LE(1, 26)
    buf.writeUInt16LE(24, 28)
    buf.writeUInt32LE(0, 30)
    buf.writeUInt32LE(pixelBytes, 34)
    for (let y = 0; y < this.h; y++) {
      const srcY = this.h - 1 - y
      const dstOff = headerSize + y * rowSize
      for (let x = 0; x < this.w; x++) {
        const si = (srcY * this.w + x) * 3
        const di = dstOff + x * 3
        buf[di] = this.px[si + 2]
        buf[di + 1] = this.px[si + 1]
        buf[di + 2] = this.px[si]
      }
    }
    return buf
  }
}

// Crisp 5x7 bitmap pixel font for HUD labels
const FONT = {
  J: ['..###', '...#.', '...#.', '...#.', '#..#.', '#..#.', '.##..'],
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  I: ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#####', '##.##', '#...#'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  '6': ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  '4': ['#..#.', '#..#.', '#..#.', '#####', '...#.', '...#.', '...#.'],
  ':': ['.....', '..#..', '..#..', '.....', '..#..', '..#..', '.....'],
  '[': ['.###.', '.#...', '.#...', '.#...', '.#...', '.#...', '.###.'],
  ']': ['.###.', '...#.', '...#.', '...#.', '...#.', '...#.', '.###.'],
  '/': ['....#', '...#.', '...#.', '..#..', '.#...', '.#...', '#....'],
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....']
}

function drawText(cv, text, cx, y, scale, gap, hex, a = 1) {
  const chW = 5 * scale
  const totalW = text.length * chW + (text.length - 1) * gap
  let x = Math.round(cx - totalW / 2)
  for (const ch of text) {
    const g = FONT[ch] || FONT[' ']
    for (let ry = 0; ry < 7; ry++) {
      for (let rx = 0; rx < 5; rx++) {
        if (g[ry][rx] === '#') cv.fillRect(x + rx * scale, y + ry * scale, scale, scale, hex, a)
      }
    }
    x += chW + gap
  }
}

const BG = 0x090a0c
const BG2 = 0x0d0f13
const LINE = 0x21252d
const ACCENT = 0x38d6ff
const TEXT = 0xe6ecf2
const MUTED = 0x646e7d

const out = join(__dirname, '..', 'build')
mkdirSync(out, { recursive: true })

// 1. Sidebar 164x314
const sb = new Canvas24(164, 314, BG)
sb.dotGrid(12, ACCENT, 0.12)
sb.fillRect(163, 0, 1, 314, LINE) // right border
sb.fillRect(0, 0, 164, 2, ACCENT, 0.85) // top accent bar

const cx = 82
const cy = 102
sb.glow(cx, cy, 56, ACCENT, 0.22)
// Corner pixel brackets
const bx = cx - 48
const by = cy - 48
const bs = 96
const bl = 12
sb.fillRect(bx, by, bl, 2, ACCENT)
sb.fillRect(bx, by, 2, bl, ACCENT)
sb.fillRect(bx + bs - bl, by, bl, 2, ACCENT)
sb.fillRect(bx + bs - 2, by, 2, bl, ACCENT)
sb.fillRect(bx, by + bs - 2, bl, 2, ACCENT)
sb.fillRect(bx, by + bs - bl, 2, bl, ACCENT)
sb.fillRect(bx + bs - bl, by + bs - 2, bl, 2, ACCENT)
sb.fillRect(bx + bs - 2, by + bs - bl, 2, bl, ACCENT)
// Dashed outer frame + inner box
sb.dashedRect(cx - 38, cy - 38, 76, 76, ACCENT, 4, 3, 0.48)
sb.strokeRect(cx - 28, cy - 28, 56, 56, LINE)
// Crosshair ticks
sb.fillRect(cx - 1, cy - 42, 2, 8, ACCENT, 0.85)
sb.fillRect(cx - 1, cy + 34, 2, 8, ACCENT, 0.85)
sb.fillRect(cx - 42, cy - 1, 8, 2, ACCENT, 0.85)
sb.fillRect(cx + 34, cy - 1, 8, 2, ACCENT, 0.85)
// 3x3 pixel matrix core
for (let gy = -1; gy <= 1; gy++) {
  for (let gx = -1; gx <= 1; gx++) {
    const px = cx + gx * 13 - 4
    const py = cy + gy * 13 - 4
    if (gx === 0 && gy === 0) sb.fillRect(px, py, 9, 9, TEXT)
    else if (gx === 0 || gy === 0) sb.fillRect(px, py, 9, 9, ACCENT)
    else sb.fillRect(px, py, 9, 9, ACCENT, 0.35)
  }
}

drawText(sb, 'JARVIS', cx, 178, 2, 6, TEXT)
sb.fillRect(cx - 50, 198, 100, 1, ACCENT, 0.55)
drawText(sb, 'WINDOWS X64', cx, 212, 1, 2, MUTED)

// Bottom badge
sb.fillRect(28, 272, 108, 22, BG2)
sb.strokeRect(28, 272, 108, 22, LINE)
drawText(sb, '[SYS::SETUP]', cx, 279, 1, 2, ACCENT)

writeFileSync(join(out, 'installer-sidebar.bmp'), sb.toBmp24())
console.log('ok sidebar 164x314')

// 2. Header 150x57
const hd = new Canvas24(150, 57, BG2)
hd.dotGrid(12, ACCENT, 0.1)
hd.fillRect(0, 56, 150, 1, LINE) // bottom border
hd.glow(128, 28, 22, ACCENT, 0.25)
drawText(hd, 'JARVIS', 68, 21, 2, 4, TEXT)
// Brand glyph matching .brand-glyph in styles.css
hd.strokeRect(122, 21, 14, 14, ACCENT, 0.6)
hd.fillRect(125, 24, 8, 8, ACCENT)

writeFileSync(join(out, 'installer-header.bmp'), hd.toBmp24())
console.log('ok header 150x57')
