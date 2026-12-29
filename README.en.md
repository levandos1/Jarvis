[Русский](README.md) | English

# Jarvis

> Independent project by `levandos1` based on [madonchik123/jarvis-agent](https://github.com/madonchik123/jarvis-agent) (MIT). Unofficial fan project, not affiliated with Marvel or Disney.

A local voice-first AI desktop assistant for Windows 10/11 x64 powered by `opencode`. Listens for the wake word, understands Russian and English, speaks with a **strictly local voice**, sees your screen, and controls Windows apps.

## Features

- **Wake word & natural dialogue** — say "Jarvis" / "Джарвис" (or custom phrases, or press `Ctrl+Alt+J`), Silero VAD, patient endpointing without cutting mid-phrase pauses, and automatic follow-up listening.
- **Local speech recognition** — GigaAM v3 (Russian) and Parakeet-TDT 110M (English; optional Whisper base / small / turbo).
- **Local TTS (no cloud)** — **F5-TTS v2 + RUAccent** (primary neural voice, NVIDIA GPU / CPU) and **Piper** (`ru_RU-jarvis-medium`, `jarvis-high`, 0 GB VRAM).
- **AI agent (`opencode`)** — free models out of the box, 230+ providers via API key, custom OpenAI-compatible endpoints (Ollama, LM Studio, vLLM), and MCP connectors (GitHub, Notion, Linear, Gmail, Google Calendar, Playwright, Filesystem, and more).
- **Windows control (`jarvis-native`, C#)** — UI Automation, clicks, typing, window management, master/per-app volume, media keys, Windows OCR, screenshot vision, on-screen element highlights, and instant commands without calling the model. Emergency stop: `Ctrl+Alt+K`.
- **Memory, routines & HUD** — persistent memory across chats, custom voice routines, floating 3D/2D HUD, dark/light themes, and automatic updates from GitHub Releases.

## Installation (Windows 10/11 x64)

1. Download **`Jarvis-Setup-x.y.z.exe`** from [Releases](https://github.com/levandos1/jarvis-agent/releases) and verify its `SHA-256` against `SHA256SUMS.txt` (unsigned installer).
2. Choose an install location:
   - default: `%LOCALAPPDATA%\Programs\Jarvis`;
   - or any drive/folder (e.g. `E:\` → automatically creates `E:\Jarvis` in portable mode).
   You can move the entire application folder later in **Settings → Models & storage**.
3. On first launch, Jarvis automatically downloads the speech models and F5 voice (resumable multi-stream downloads with SHA-256 checks; existing valid files are skipped). If Python 3.10–3.12 x64 is missing, Jarvis offers to install an isolated Python 3.11 inside the app folder without touching your system Python.
4. Configs, settings, memory, and chats always live in `%APPDATA%\Jarvis` and survive updates and reinstalls. The uninstaller includes an opt-in checkbox to delete configs and memory (unchecked by default).

## Requirements

- **Windows 10/11 x64** and a microphone.
- **~6–9 GB** free disk space (speech models + Piper + F5).
- An **NVIDIA GPU** is recommended for fast F5 synthesis (Piper runs on CPU).
- For Russian OCR, install the Russian language pack in Windows (*Settings → Time & language*).

## Build from Source

Requires **Node.js 22+**, Git, and the **.NET 8 SDK**.

```bash
git clone https://github.com/levandos1/jarvis-agent.git
cd jarvis-agent
npm install
npm run native   # builds jarvis-native.exe
npm run dev      # run in development mode
npm run dist     # build NSIS installer into release/
```

## License

MIT. Third-party components and models retain their own licenses — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
