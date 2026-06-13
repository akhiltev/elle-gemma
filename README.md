# Elle — Gemma 4 Desktop

A standalone desktop AI app that runs **Google's Gemma 4** models 100% locally
via **llama.cpp** — no Ollama, no cloud, no third-party AI runtime required.

- 🤖 **Gemma 4** (E2B / E4B / 12B / 27B) — Apache 2.0, Google DeepMind
- ⚙️ **llama.cpp** inference engine — MIT license, auto-downloaded
- 💬 Chat, 🧩 Models manager, 🛠️ AI Agents, 📊 Performance monitor
- 🔒 Fully offline after first model download — your data never leaves your machine

---

## Build the Windows .exe

**Requirements:** [Node.js 18+](https://nodejs.org) (includes npm)

1. Extract this zip anywhere, e.g. `C:\elle-gemma`
2. Double-click **`build-windows.bat`**
   - This runs `npm install` then `npx electron-builder --win --x64`
   - First run downloads Electron + NSIS installer tooling from GitHub (~150 MB) — needs normal internet access
3. When finished, the `dist/` folder contains:
   - **`Elle Setup 1.0.0.exe`** — full installer (Start Menu shortcut, uninstaller)
   - **`Elle 1.0.0.exe`** — portable, no install needed

### Manual build
```bash
npm install
npx electron-builder --win --x64
```

## Build for macOS / Linux
```bash
./build-mac.sh     # → dist/*.dmg
./build-linux.sh   # → dist/*.AppImage, *.deb
```

---

## How it works

On first launch:
1. Go to **Models** tab
2. Click **Download Engine** — fetches the latest `llama.cpp` release for your OS/GPU (CUDA/Metal/CPU auto-detected) from `github.com/ggml-org/llama.cpp`
3. Download a **Gemma 4** model (E2B recommended to start — 1.4 GB) — fetched directly from Hugging Face (`ggml-org` / `unsloth` repos)
4. Click **Use** to load the model — `llama-server` starts locally on `127.0.0.1`
5. Chat! All inference happens on your machine.

## Project structure
```
elle-gemma/
├── src/
│   ├── main.js       # Electron main process — engine/model management, llama-server lifecycle
│   ├── preload.js    # Secure IPC bridge
│   └── index.html    # Full UI (chat, models, agents, performance, settings)
├── assets/
│   ├── icon.ico/.icns/.png  # App icons (all sizes)
│   └── LICENSE.txt   # Apache 2.0 + third-party notices
├── package.json      # electron-builder config
└── build-*.{bat,sh}  # One-click build scripts
```

## Licenses
- **Elle app** — Apache 2.0
- **Gemma 4** model weights — Apache 2.0, © Google DeepMind ([ai.google.dev/gemma](https://ai.google.dev/gemma))
- **llama.cpp** — MIT, © Georgi Gerganov ([github.com/ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp))
- **GGUF files** — Apache 2.0, hosted by `ggml-org` and `unsloth` on Hugging Face
- **Electron** — MIT
