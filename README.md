<p align="center">
  <img src="docs/media/hero-banner.gif" alt="Jarvis — local voice AI agent" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/levandos1/jarvis-agent/releases"><img src="https://img.shields.io/badge/Windows-10%2F11%20x64-090a0c?style=flat-square&labelColor=101216&color=38d6ff" alt="Windows 10/11 x64" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-090a0c?style=flat-square&labelColor=101216&color=3df0a8" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/voice-F5--TTS%20v2%20%7C%20Piper-090a0c?style=flat-square&labelColor=101216&color=38d6ff" alt="Local Voice" />
  <img src="https://img.shields.io/badge/node-22%2B-090a0c?style=flat-square&labelColor=101216&color=9ba5b4" alt="Node 22+" />
</p>

<p align="center">
  Русский · <a href="README.en.md">English</a>
</p>

> Самостоятельный проект `levandos1` на базе [madonchik123/jarvis-agent](https://github.com/madonchik123/jarvis-agent) (MIT). Неофициальный фанатский проект, не связан с Marvel и Disney.

Локальный голосовой ИИ-агент для Windows 10/11 x64 на базе `opencode`. Слушает фразу активации, понимает русскую и английскую речь, отвечает **строго локальным голосом**, видит экран и управляет приложениями Windows.

---

## Архитектура голосового диалога

<p align="center">
  <img src="docs/media/voice-pipeline.gif" alt="Voice pipeline: mic -> smart turn -> asr -> agent -> tts -> vram guard" width="100%" />
</p>

- **Естественный диалог и перебивание** — три режима (`свободное` / `по имени` / `выкл`), фильтр эха и бэкченнелов («угу», «ага»), пауза и продолжение («погоди» → «ладно, продолжай»), умное закрытие диалога (`expect_reply`, `[IGNORE]` для фоновой речи).
- **Smart Turn v3 + Silero VAD** — локальная ONNX-модель отличает законченную фразу от паузы на середине мысли и не обрывает речь.
- **Распознавание речи (локально)** — GigaAM v3 (русский) и Parakeet-TDT 110M (английский; опционально Whisper base / small / turbo).
- **Локальная озвучка (без облака)** — **F5-TTS v2 + RUAccent** (основной нейросетевой голос, NVIDIA GPU / CPU) и **Piper** (`ru_RU-jarvis-medium`, `jarvis-high`, 0 ГБ VRAM).
- **VRAM Guard** — при нехватке видеопамяти (игры, тяжёлые приложения) Джарвис заранее предупреждает записанной фразой своим голосом, выгружает F5-TTS, отвечает текстом и автоматически возвращается, когда память освободится.

---

## Возможности

- **ИИ-агент (`opencode`)** — бесплатные модели из коробки, 230+ провайдеров по API-ключу, свои OpenAI-совместимые endpoints (Ollama, LM Studio, vLLM) и MCP-коннекторы (GitHub, Notion, Linear, Gmail, Google Календарь, Playwright, Filesystem и др.).
- **Управление Windows (`jarvis-native`, C#)** — UI Automation, клики, ввод, окна, громкость (общая и по приложениям), медиаклавиши, Windows OCR, зрение по скриншотам, подсветка элементов и мгновенные команды без модели.
- **Все чаты в боковой панели** — раскрывающийся список диалогов с поиском, переименованием, удалением и автоматическим пробуждением агента.
- **Память, команды и интерфейс** — постоянная память, голосовые рутины, плавающий 3D/2D HUD, тёмная и светлая темы, автообновления из GitHub Releases.

---

## Горячие клавиши

| Комбинация | Действие |
|---|---|
| `Ctrl+Alt+J` | Начать / остановить прослушивание |
| `Ctrl+Alt+K` | Аварийная остановка задачи и управления ПК |

---

## Установка (Windows 10/11 x64)

1. Скачайте **`Jarvis-Setup-x.y.z.exe`** из раздела [Releases](https://github.com/levandos1/jarvis-agent/releases) и сверьте `SHA-256` по файлу `SHA256SUMS.txt` (установщик не подписан).
2. Выберите папку установки:
   - по умолчанию: `%LOCALAPPDATA%\Programs\Jarvis`;
   - либо любой диск или папку (например, `E:\` → автоматически создастся `E:\Jarvis` в portable-режиме).
   Позже всю папку программы можно целиком перенести в **Настройки → Модели и хранилище**.
3. При первом запуске Jarvis сам скачает речевые модели и голос F5 (многопоточная докачка с проверкой SHA-256, уже скачанные файлы пропускаются). Если на ПК нет Python 3.10–3.12 x64, Jarvis предложит поставить изолированный Python 3.11 внутрь папки программы, не трогая системный.
4. Конфиги, настройки, память и чаты всегда хранятся в `%APPDATA%\Jarvis` и сохраняются при обновлении или переустановке. При удалении есть галочка «Удалить все конфиги и память» (по умолчанию выключена).

---

## Требования

- **Windows 10/11 x64** и микрофон.
- **~6–9 ГБ** свободного места на диске (речевые модели + Piper + F5).
- Видеокарта **NVIDIA** рекомендуется для быстрого синтеза F5 (на CPU работает Piper).
- Для русского OCR добавьте русский языковой пакет Windows (*Параметры → Время и язык*).

---

## Сборка из исходников

Нужны **Node.js 22+**, Git и **.NET 8 SDK**.

```bash
git clone https://github.com/levandos1/jarvis-agent.git
cd jarvis-agent
npm install
npm run native   # собирает jarvis-native.exe
npm run dev      # запуск в режиме разработки
npm run dist     # сборка установщика в release/
```

---

## Лицензия

MIT. Сторонние компоненты и модели сохраняют свои лицензии — см. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
