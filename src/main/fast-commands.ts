import { normalize } from '../shared/textmatch'

/**
 * Instant commands that need no language model: volume, media keys, desktop. Matched on the normalised phrase, executed
 * with the native helper and answered with a short spoken confirmation — "louder" takes ~300 ms instead of an agent turn.
 */
export interface FastAction {
  kind: 'volume' | 'media' | 'desktop' | 'voice'
  action: string
  level?: number
  step?: number
  say: [string, string] // [ru, en]
}

// numbers spelled out in speech (the recogniser may write digits or words)
const TENS_RU: Record<string, number> = { двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60, семьдесят: 70, восемьдесят: 80, девяносто: 90 }
const UNITS_RU: Record<string, number> = { ноль: 0, один: 1, два: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18, девятнадцать: 19 }
const TENS_EN: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 }
const UNITS_EN: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 }

function lookupNum(map: Record<string, number>, key: string): number | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined
}

function level(s: string): number | null {
  const d = s.match(/\b(\d{1,3})\b/)
  if (d) return Math.min(100, Number(d[1]))
  const words = s.split(' ')
  if (words.includes('сто') || words.includes('hundred')) return 100
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const tensRu = lookupNum(TENS_RU, w)
    if (tensRu !== undefined) {
      const next = words[i + 1]
      const unit = next ? lookupNum(UNITS_RU, next) : undefined
      return Math.min(100, tensRu + (unit !== undefined && unit < 10 ? unit : 0))
    }
    const tensEn = lookupNum(TENS_EN, w)
    if (tensEn !== undefined) {
      const next = words[i + 1]
      const unit = next ? lookupNum(UNITS_EN, next) : undefined
      return Math.min(100, tensEn + (unit !== undefined && unit < 10 ? unit : 0))
    }
    const unitRu = lookupNum(UNITS_RU, w)
    if (unitRu !== undefined) return unitRu
    const unitEn = lookupNum(UNITS_EN, w)
    if (unitEn !== undefined) return unitEn
  }
  return null
}

export function matchFast(raw: string): FastAction | null {
  const t = normalize(raw)
  if (!t || t.length > 60) return null
  const strip = t.replace(/^(джарвис |jarvis |пожалуйста |please |сделай |make it |can you |could you |ты можешь |можешь )+/, '').replace(/ (пожалуйста|please|сэр|sir)$/, '')

  // ---- absolute volume: "громкость 40", "volume to 40 percent", "сделай звук на тридцать процентов"
  if (/^(громкость|звук|volume|set volume)( на| до| to| at)? /.test(strip) || /^(поставь|установи|set) (громкость|звук|volume)( на| до| to)? /.test(strip)) {
    const l = level(strip)
    if (l !== null) return { kind: 'volume', action: 'set', level: l, say: [`Громкость ${l} процентов, сэр.`, `Volume at ${l} percent, sir.`] }
  }
  if (/^(выключи звук|отключи звук|без звука|заглуши( звук)?|mute( the)?( sound| volume)?|silence)$/.test(strip)) return { kind: 'volume', action: 'mute', say: ['Звук выключен.', 'Muted.'] }
  if (/^(включи звук|верни звук|unmute( the)?( sound| volume)?)$/.test(strip)) return { kind: 'volume', action: 'unmute', say: ['Звук включён.', 'Sound is back on.'] }
  if (/^(погромче|громче|прибавь( звук| громкость)?|добавь( звук| громкость)?|увеличь( громкость| звук)?|louder|volume up|turn (it |the volume |the sound )?up|increase( the)? volume|raise( the)? volume)$/.test(strip)) return { kind: 'volume', action: 'up', step: 10, say: ['Громче.', 'Louder.'] }
  if (/^(потише|тише|убавь( звук| громкость)?|уменьши( громкость| звук)?|quieter|softer|volume down|turn (it |the volume |the sound )?down|decrease( the)? volume|lower( the)? volume)$/.test(strip)) return { kind: 'volume', action: 'down', step: 10, say: ['Тише.', 'Quieter.'] }
  if (/^(намного |сильно )?(громче|тише)$/.test(strip)) return { kind: 'volume', action: strip.endsWith('громче') ? 'up' : 'down', step: 25, say: ['Сделано.', 'Done.'] }

  // ---- media keys
  if (/^(пауза|поставь на паузу|останови музыку|останови( воспроизведение)?|pause( the)?( music| song| video| track)?|stop( the)? music)$/.test(strip)) return { kind: 'media', action: 'play_pause', say: ['Пауза.', 'Paused.'] }
  if (/^(продолжи|продолжай( играть)?|сними с паузы|resume( the)?( music| playback)?|unpause|play)$/.test(strip)) return { kind: 'media', action: 'play_pause', say: ['Продолжаю.', 'Resuming.'] }
  if (/^(следующий( трек| песня| клип)?|дальше|следующая( песня)?|переключи( трек)?|next( track| song)?|skip( this)?( track| song)?)$/.test(strip)) return { kind: 'media', action: 'next', say: ['Следующий.', 'Next.'] }
  if (/^(предыдущий( трек| песня)?|назад|предыдущая( песня)?|previous( track| song)?|go back|last (track|song))$/.test(strip)) return { kind: 'media', action: 'previous', say: ['Предыдущий.', 'Previous.'] }

  // ---- local voice engine (VRAM unload / reload)
  if (/^(загрузи|верни|подними|восстанови)( локальный)? голос( обратно)?$/.test(strip) || /^(reload|restore|load)( the)?( local)? voice( back)?$/.test(strip)) {
    return { kind: 'voice', action: 'reload', say: ['Загружаю голос, сэр.', 'Reloading voice, sir.'] }
  }
  if (/^(выгрузи|отключи|убери)( локальный)? голос( для игры)?$/.test(strip) || /^освободи (видеопамять|врем|vram)$/.test(strip) || /^(unload|free)( the)?( local)? voice$/.test(strip) || /^free vram$/.test(strip)) {
    return { kind: 'voice', action: 'unload', say: ['Выгружаю голос, сэр.', 'Unloading voice, sir.'] }
  }

  // ---- desktop
  if (/^(сверни все( окна)?|покажи рабочий стол|убери все окна|show( the)? desktop|minimi[sz]e all( windows)?|hide all windows)$/.test(strip)) return { kind: 'desktop', action: 'show_desktop', say: ['Рабочий стол, сэр.', 'Desktop, sir.'] }
  if (/^(верни( все)? окна|разверни все( окна)?|restore( all)?( windows)?|bring back( my)? windows)$/.test(strip)) return { kind: 'desktop', action: 'restore_all', say: ['Окна возвращены.', 'Windows restored.'] }
  if (/^(заблокируй( компьютер| экран| пк)?|lock( the)?( computer| screen| pc)?)$/.test(strip)) return { kind: 'desktop', action: 'lock', say: ['Блокирую.', 'Locking.'] }
  return null
}
