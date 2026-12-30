// The document spec Jarvis writes (one shape for DOCX and PDF) and the deck spec (PPTX).

export type DocTemplate = 'gost' | 'modern' | 'business' | 'academic'

export interface DocBlock {
  type: 'heading' | 'paragraph' | 'bullets' | 'numbered' | 'table' | 'image' | 'diagram' | 'quote' | 'pagebreak' | 'references' | 'note'
  text?: string
  level?: number
  items?: string[]
  header?: string[]
  rows?: string[][]
  caption?: string
  path?: string
  width?: number
  /** diagram: Mermaid source, rendered to an image when the document is built */
  mermaid?: string
  /** image: attribution line (author, licence, source) — required for CC BY / BY-SA images */
  credit?: string
}

export interface TitlePage {
  organization?: string // ministry / university line(s), "\n" separated
  faculty?: string
  department?: string
  work_type?: string // "КУРСОВАЯ РАБОТА", "Реферат", "Отчёт по практике"
  discipline?: string
  topic?: string
  author?: string
  group?: string
  supervisor?: string
  city?: string
  year?: string
}

export interface DocSpec {
  title?: string
  subtitle?: string
  author?: string
  template?: DocTemplate
  title_page?: TitlePage
  toc?: boolean
  page_numbers?: boolean
  blocks: DocBlock[]
}

export interface SlideSpec {
  layout: 'title' | 'section' | 'bullets' | 'two_column' | 'image' | 'diagram' | 'quote' | 'stats' | 'table' | 'timeline' | 'closing'
  title?: string
  subtitle?: string
  bullets?: string[]
  left?: { title?: string; bullets?: string[] }
  right?: { title?: string; bullets?: string[] }
  image?: string
  quote?: string
  author?: string
  stats?: { value: string; label: string }[]
  steps?: { title: string; text?: string }[]
  header?: string[]
  rows?: string[][]
  notes?: string
  /** Mermaid source for a diagram / chart (layout "diagram", or the picture beside bullets) */
  diagram?: string
  caption?: string
  credit?: string
  /** how the picture fills its box: photos cover (cropped), diagrams contain (whole) */
  fit?: 'cover' | 'contain'
}

export interface DeckSpec {
  title: string
  subtitle?: string
  author?: string
  theme?: 'midnight' | 'clean' | 'ocean' | 'warm' | 'forest' | 'mono'
  slides: SlideSpec[]
}

/** **bold**, *italic*, `code` → runs */
export function inlineRuns(s: string): { text: string; bold?: boolean; italic?: boolean; code?: boolean }[] {
  const out: { text: string; bold?: boolean; italic?: boolean; code?: boolean }[] = []
  const re = /\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|`([^`]+)`/g
  let i = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) {
    if (m.index > i) out.push({ text: s.slice(i, m.index) })
    if (m[1] != null) out.push({ text: m[1], bold: true })
    else if (m[2] != null) out.push({ text: m[2], italic: true })
    else out.push({ text: m[3], code: true })
    i = m.index + m[0].length
  }
  if (i < s.length) out.push({ text: s.slice(i) })
  return out.length ? out : [{ text: '' }]
}

/** width/height of a PNG / JPEG / GIF / BMP from its header (no image library needed) */
export function imageSize(b: Buffer): { w: number; h: number; type: 'png' | 'jpg' | 'gif' | 'bmp' } | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) {
    const w = b.readUInt32BE(16)
    const h = b.readUInt32BE(20)
    return w > 0 && h > 0 ? { w, h, type: 'png' } : null
  }
  if (b.length > 10 && b.toString('ascii', 0, 3) === 'GIF') {
    const w = b.readUInt16LE(6)
    const h = b.readUInt16LE(8)
    return w > 0 && h > 0 ? { w, h, type: 'gif' } : null
  }
  if (b.length > 26 && b.toString('ascii', 0, 2) === 'BM') {
    const w = b.readInt32LE(18)
    const h = Math.abs(b.readInt32LE(22))
    return w > 0 && h > 0 ? { w, h, type: 'bmp' } : null
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2
    while (o + 1 < b.length) {
      if (b[o] !== 0xff) return null
      while (o < b.length && b[o] === 0xff) o++
      if (o >= b.length) return null
      const marker = b[o++]
      if (marker === 0xd9 || marker === 0xda) return null // EOI / SOS before SOF
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue // standalone markers
      if (o + 1 >= b.length) return null
      const len = b.readUInt16BE(o)
      if (len < 2 || o + len > b.length) return null
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (o + 7 > b.length) return null
        const h = b.readUInt16BE(o + 3)
        const w = b.readUInt16BE(o + 5)
        return w > 0 && h > 0 ? { w, h, type: 'jpg' } : null
      }
      o += len
    }
  }
  return null
}
