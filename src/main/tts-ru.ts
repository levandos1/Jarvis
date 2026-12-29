/**
 * Pure Russian text preprocessor for Piper (espeak-ng).
 * Piper reads `+` stress markers literally as "плюс", so pronunciation entries omit `+`
 * and any stray stress marks attached to Cyrillic letters are stripped.
 */

export const RU_PRONUNCIATION_MAP: Record<string, string> = {
  Jarvis: 'Джарвис',
  jarvis: 'джарвис',
  JARVIS: 'Джарвис',
  Python: 'Пайтон',
  python: 'пайтон',
  API: 'эй-пи-ай',
  GPU: 'джи-пи-ю',
  CPU: 'си-пи-ю',
  RAM: 'оперативная память',
  VRAM: 'видеопамять',
  PDF: 'пи-ди-эф',
  URL: 'ю-эр-эль',
  HTML: 'эйч-ти-эм-эль',
  CSS: 'си-эс-эс',
  JSON: 'джейсон',
  Windows: 'Виндоус',
  Google: 'Гугл',
  GitHub: 'ГитХаб',
  Telegram: 'Телеграм',
  Discord: 'Дискорд',
  YouTube: 'Ютуб',
  Chrome: 'Хром',
  Spotify: 'Спотифай',
  OpenAI: 'ОупенЭйАй',
  OK: 'окей',
  ok: 'окей',
  'Wi-Fi': 'вай-фай',
  Steam: 'Стим',
  'VS Code': 'Ви-Эс Код',
  Firefox: 'Файрфокс',
  Edge: 'Эдж',
  WhatsApp: 'Вотсап',
  Notion: 'Ноушен',
  Obsidian: 'Обсидиан',
  Excel: 'Эксель',
  Word: 'Ворд',
  PowerPoint: 'ПауэрПоинт',
  Bluetooth: 'Блютуз',
  ChatGPT: 'Чат-Джи-Пи-Ти',
  Claude: 'Клод',
  Gemini: 'Джемини',
  VPN: 'ви-пи-эн'
}

const PRONUNCIATION_REGEX = new RegExp(
  `(?<![A-Za-z])(${Object.keys(RU_PRONUNCIATION_MAP)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})(?![A-Za-z])`,
  'g'
)

const UNITS_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять']
const UNITS_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять']
const TEENS = [
  'десять',
  'одиннадцать',
  'двенадцать',
  'тринадцать',
  'четырнадцать',
  'пятнадцать',
  'шестнадцать',
  'семнадцать',
  'восемнадцать',
  'девятнадцать'
]
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто']
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот']

const FRAC_UNITS: Record<number, [string, string, string]> = {
  1: ['десятая', 'десятых', 'десятых'],
  2: ['сотая', 'сотых', 'сотых'],
  3: ['тысячная', 'тысячных', 'тысячных'],
  4: ['десятитысячная', 'десятитысячных', 'десятитысячных'],
  5: ['стотысячная', 'стотысячных', 'стотысячных'],
  6: ['миллионная', 'миллионных', 'миллионных']
}

function pluralRu(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.trunc(n)) % 100
  const last = abs % 10
  if (abs >= 11 && abs <= 19) return many
  if (last === 1) return one
  if (last >= 2 && last <= 4) return few
  return many
}

function tripletToWords(n: number, feminine: boolean): string {
  const parts: string[] = []
  const h = Math.floor(n / 100)
  const rem = n % 100
  if (h) parts.push(HUNDREDS[h])
  if (rem >= 10 && rem <= 19) {
    parts.push(TEENS[rem - 10])
  } else {
    const t = Math.floor(rem / 10)
    const u = rem % 10
    if (t) parts.push(TENS[t])
    if (u) parts.push((feminine ? UNITS_F : UNITS_M)[u])
  }
  return parts.join(' ')
}

export function intToRussianWords(n: number, feminine = false): string {
  if (!Number.isFinite(n)) return ''
  const v = Math.trunc(n)
  if (v === 0) return 'ноль'
  if (v < 0) return `минус ${intToRussianWords(-v, feminine)}`
  if (v > 999_999_999) return String(v)

  const parts: string[] = []
  const millions = Math.floor(v / 1_000_000)
  const thousands = Math.floor((v % 1_000_000) / 1_000)
  const rest = v % 1_000

  if (millions) {
    parts.push(tripletToWords(millions, false))
    parts.push(pluralRu(millions, 'миллион', 'миллиона', 'миллионов'))
  }
  if (thousands) {
    parts.push(tripletToWords(thousands, true))
    parts.push(pluralRu(thousands, 'тысяча', 'тысячи', 'тысяч'))
  }
  if (rest) parts.push(tripletToWords(rest, feminine))
  return parts.join(' ')
}

function decimalToRussianWords(sign: string, intStr: string, fracStr: string): string {
  const prefix = sign === '-' ? 'минус ' : ''
  const intVal = parseInt(intStr, 10)
  const intWords = intToRussianWords(intVal, true)
  const intUnit = pluralRu(intVal, 'целая', 'целых', 'целых')

  const fracVal = parseInt(fracStr, 10)
  const unit = FRAC_UNITS[fracStr.length]
  if (unit) {
    const fracWords = intToRussianWords(fracVal, true)
    const fracUnit = pluralRu(fracVal, unit[0], unit[1], unit[2])
    return `${prefix}${intWords} ${intUnit} ${fracWords} ${fracUnit}`
  }
  const digits = fracStr
    .split('')
    .map((d) => intToRussianWords(parseInt(d, 10)))
    .join(' ')
  return `${prefix}${intWords} точка ${digits}`
}

function numberWordsForPercent(raw: string): string {
  const m = /^(-?)(\d+)(?:[.,](\d+))?$/.exec(raw)
  if (!m) return raw
  const [, sign, intStr, fracStr] = m
  if (fracStr) return `${decimalToRussianWords(sign, intStr, fracStr)} процента`
  const n = parseInt(sign + intStr, 10)
  return `${intToRussianWords(n)} ${pluralRu(n, 'процент', 'процента', 'процентов')}`
}

export function normalizeNumbersRu(text: string): string {
  let out = text

  // 1. Time HH:MM
  out = out.replace(/(?<![\p{L}\d])([01]?\d|2[0-3]):([0-5]\d)(?![\p{L}\d])/gu, (_m, hh: string, mm: string) => {
    const h = parseInt(hh, 10)
    const min = parseInt(mm, 10)
    const hPart = `${intToRussianWords(h)} ${pluralRu(h, 'час', 'часа', 'часов')}`
    if (min === 0) return hPart
    return `${hPart} ${intToRussianWords(min, true)} ${pluralRu(min, 'минута', 'минуты', 'минут')}`
  })

  // 2. Percent
  out = out.replace(/(?<![\p{L}\d])(-?\d+(?:[.,]\d+)?)\s*%/gu, (_m, num: string) => numberWordsForPercent(num))

  // 3. Numeric ranges (e.g. 5-10, -5–10, 10—20)
  out = out.replace(
    /(?<![\p{L}\d.,])(-?\d+)\s*([-–—])\s*(-?\d+)(?![\p{L}\d.,])/gu,
    (_m, a: string, _dash: string, b: string) => `${intToRussianWords(parseInt(a, 10))} — ${intToRussianWords(parseInt(b, 10))}`
  )

  // 4. Decimals (explicitly preserve minus for values like -0.5)
  out = out.replace(
    /(?<![\p{L}\d])(-?)(\d+)[.,](\d+)(?![\p{L}\d])/gu,
    (_m, sign: string, intStr: string, fracStr: string) => decimalToRussianWords(sign, intStr, fracStr)
  )

  // 5. Signed and unsigned integers
  out = out.replace(/(?<![\p{L}\d])(-?)(\d+)(?![\p{L}\d])/gu, (_m, sign: string, digits: string) =>
    intToRussianWords(parseInt(sign + digits, 10))
  )

  return out
}

export function preparePiperRuText(text: string): string {
  const replaced = text.replace(PRONUNCIATION_REGEX, (match) => RU_PRONUNCIATION_MAP[match] ?? match)
  const noStress = replaced.replace(/\+(?=[а-яёА-ЯЁ])/g, '').replace(/(?<=[а-яёА-ЯЁ])\+/g, '')
  return normalizeNumbersRu(noStress).replace(/\s+/g, ' ').trim()
}
