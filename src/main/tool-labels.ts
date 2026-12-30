import type { ToolEvent } from '../shared/types'

/** Human-readable "what I'm doing right now" line built from a tool name and its arguments. */
export function toolLabel(name: string, t: ToolEvent, lang: 'ru' | 'en', stepCount: number, spoken = false): string {
  const ru = lang === 'ru'
  const i: any = t.input || {}
  const clip = (v: unknown, n = 40) => {
    const x = String(v ?? '').replace(/\s+/g, ' ').trim()
    return x.length > n ? x.slice(0, n - 1) + '…' : x
  }
  const host = (u: unknown) => {
    try {
      return new URL(String(u)).host.replace(/^www\./, '')
    } catch {
      return clip(u, 40)
    }
  }
  const app = i.app ? clip(i.app, 28) : ''
  const q = (ruText: string, enText: string, arg?: string) =>
    [arg ? `${ruText}: ${arg}` : ruText, arg ? `${enText}: ${arg}` : enText] as [string, string]
  const map: Record<string, [string, string]> = {
    screen: ['Читаю экран', 'Reading the screen'],
    ask_screen: q('Разглядываю экран', 'Studying the screen', clip(i.question, 40)),
    windows: ['Проверяю открытые окна', 'Checking open windows'],
    focus_window: q('Переключаюсь на окно', 'Switching to window', clip(i.title || i.name || i.app, 30)),
    list_apps: ['Смотрю запущенные приложения', 'Listing running apps'],
    get_app_state: app ? [`Изучаю окно «${app}»`, `Inspecting “${app}”`] : ['Изучаю окно приложения', 'Inspecting the app window'],
    click:
      i.element_index != null
        ? [`Нажимаю элемент №${i.element_index}${app ? ` в «${app}»` : ''}`, `Clicking element #${i.element_index}${app ? ` in “${app}”` : ''}`]
        : ['Нажимаю на экране', 'Clicking on screen'],
    click_text: q('Нажимаю', 'Clicking', i.text ? `«${clip(i.text, 30)}»` : ''),
    act: i.action === 'type' ? q('Ввожу текст', 'Typing', i.text ? `«${clip(i.text, 30)}»` : '') : ['Действую по карте экрана', 'Acting on the screen map'],
    set_value: q('Заполняю поле', 'Filling a field', i.value ? `«${clip(i.value, 30)}»` : ''),
    type_text: q('Печатаю', 'Typing', i.text ? `«${clip(i.text, 30)}»` : ''),
    press_key: q('Нажимаю клавишу', 'Pressing', clip(i.key, 24)),
    keys: q('Нажимаю', 'Pressing', clip(i.keys || i.key, 24)),
    scroll: ['Прокручиваю', 'Scrolling'],
    drag: ['Перетаскиваю', 'Dragging'],
    perform_secondary_action: q('Выполняю действие', 'Performing action', clip(i.action, 24)),
    wait: ['Жду, пока всё загрузится', 'Waiting for things to load'],
    wait_for: q('Жду появления', 'Waiting for', i.text ? `«${clip(i.text, 30)}»` : i.window ? `«${clip(i.window, 30)}»` : ''),
    open_app: q('Запускаю', 'Launching', clip(i.name || i.app, 30)),
    open_url: q('Открываю сайт', 'Opening', host(i.url)),
    highlight: ['Показываю на экране', 'Pointing it out'],
    clipboard_get: ['Читаю буфер обмена', 'Reading the clipboard'],
    clipboard_set: ['Копирую в буфер обмена', 'Copying to the clipboard'],
    bash: [spoken ? 'Выполняю команду' : `Команда: ${clip(i.command, 50)}`, spoken ? 'Running a command' : `Command: ${clip(i.command, 50)}`],
    webfetch: q('Читаю страницу', 'Reading', host(i.url)),
    websearch: q('Ищу в интернете', 'Searching the web', clip(i.query, 40)),
    read: q('Читаю файл', 'Reading', clip(String(i.filePath || i.path || '').split(/[\\/]/).pop(), 30)),
    write: q('Записываю файл', 'Writing', clip(String(i.filePath || i.path || '').split(/[\\/]/).pop(), 30)),
    edit: q('Правлю файл', 'Editing', clip(String(i.filePath || i.path || '').split(/[\\/]/).pop(), 30)),
    glob: ['Ищу файлы', 'Searching for files'],
    grep: q('Ищу в файлах', 'Searching files', clip(i.pattern, 30)),
    paste: ['Вставляю текст', 'Pasting text'],
    window_control: q(
      i.action === 'close' ? 'Закрываю окно' : i.action === 'minimize' ? 'Сворачиваю окно' : i.action === 'maximize' ? 'Разворачиваю окно' : 'Расставляю окно',
      i.action === 'close' ? 'Closing the window' : i.action === 'minimize' ? 'Minimising the window' : i.action === 'maximize' ? 'Maximising the window' : 'Arranging the window',
      app
    ),
    volume: q('Громкость', 'Volume', i.level != null ? String(i.level) + '%' : String(i.action || '')),
    media: ['Управляю плеером', 'Controlling playback'],
    desktop: ['Рабочий стол', 'Desktop'],
    sequence: ['Выполняю последовательность действий', 'Running an input sequence'],
    mouse: ['Управляю мышью', 'Using the mouse'],
    hold_key: q('Удерживаю клавишу', 'Holding a key', clip(i.keys, 12)),
    scroll_at: ['Прокручиваю', 'Scrolling'],
    type: q('Печатаю', 'Typing', i.text ? `«${clip(i.text, 30)}»` : ''),
    doc_read: q('Читаю документ', 'Reading the document', clip(String(i.path || '').split(/[\\/]/).pop(), 30)),
    doc_create: q(i.format === 'pdf' ? 'Создаю PDF' : 'Создаю документ', i.format === 'pdf' ? 'Creating a PDF' : 'Creating a document', i.title ? `«${clip(i.title, 30)}»` : ''),
    slides_create: q('Делаю презентацию', 'Building the presentation', i.title ? `«${clip(i.title, 30)}»` : ''),
    doc_edit: q('Правлю документ', 'Editing the document', clip(String(i.path || '').split(/[\\/]/).pop(), 30)),
    doc_convert: q('Конвертирую в', 'Converting to', String(i.to || '').toUpperCase()),
    image_search: q('Ищу картинки', 'Finding images', i.query ? `«${clip(i.query, 30)}»` : ''),
    diagram_create: ['Рисую схему', 'Drawing a diagram'],
    remember: ['Запоминаю', 'Remembering'],
    recall: ['Вспоминаю', 'Recalling'],
    forget: ['Забываю', 'Forgetting'],
    routine_save: q('Сохраняю команду', 'Saving command', clip(i.name, 30)),
    routine_run: q('Выполняю команду', 'Running command', clip(i.name, 30))
  }
  const m = map[name]
  const step = stepCount > 1 && !spoken ? (ru ? ` · шаг ${stepCount}` : ` · step ${stepCount}`) : ''
  if (!m) return (ru ? `Выполняю: ${name.replace(/_/g, ' ')}` : `Running: ${name.replace(/_/g, ' ')}`) + (spoken ? '' : '…') + step
  return (ru ? m[0] : m[1]) + (spoken ? (ru ? ', сэр.' : ', sir.') : '…') + step
}
