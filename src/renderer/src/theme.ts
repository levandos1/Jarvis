export function parseHex(hex: string): [number, number, number] {
  const clean = (hex || '#38d6ff').replace('#', '').trim()
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0').slice(0, 6)
  const n = parseInt(full, 16)
  if (Number.isNaN(n)) return [56, 214, 255]
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const ch = [r, g, b].map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}

let schemeMql: MediaQueryList | null = null
let schemeListener: ((e: MediaQueryListEvent) => void) | null = null

export function applyTheme(accent: string, theme: 'dark' | 'light' | 'system') {
  const root = document.documentElement
  const safeAccent = /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(accent) ? accent : '#38d6ff'
  const rgb = parseHex(safeAccent)
  const lum = relativeLuminance(rgb)
  const fg = lum > 0.36 ? '#07090c' : '#f4f8fc'

  root.style.setProperty('--accent', safeAccent)
  root.style.setProperty('--accent-rgb', `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`)
  root.style.setProperty('--accent-fg', fg)

  if (schemeMql && schemeListener) {
    schemeMql.removeEventListener('change', schemeListener)
    schemeListener = null
  }
  if (theme === 'system' && typeof matchMedia === 'function') {
    const mql = matchMedia('(prefers-color-scheme: light)')
    schemeMql = mql
    root.setAttribute('data-theme', mql.matches ? 'light' : 'dark')
    schemeListener = (e) => root.setAttribute('data-theme', e.matches ? 'light' : 'dark')
    mql.addEventListener('change', schemeListener)
  } else {
    root.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark')
  }
}
