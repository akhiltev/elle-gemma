'use strict';

const { app, BrowserWindow, ipcMain, shell, Menu } = require('electron');
const path   = require('path');
const fs     = require('fs');
const https  = require('https');
const http   = require('http');
const os     = require('os');
const cp     = require('child_process');

// ── Paths ──────────────────────────────────────────────────────────────────
const USER_DATA  = app.getPath('userData');
const MODELS_DIR = path.join(USER_DATA, 'models');
const BIN_DIR    = path.join(USER_DATA, 'bin');
const LOG_PATH   = path.join(USER_DATA, 'elle.log');

[MODELS_DIR, BIN_DIR].forEach(d => fs.mkdirSync(d, { recursive: true }));

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

let mainWindow   = null;
let llamaProc    = null;
let llamaPort    = 8765;
let currentModel = null;

// ── Logging ────────────────────────────────────────────────────────────────
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try { fs.appendFileSync(LOG_PATH, line); } catch {}
}

// ── HTTP helpers ───────────────────────────────────────────────────────────
// Allow corporate proxy / self-signed certs
const httpsAgent = new (require('https').Agent)({ rejectUnauthorized: false });

function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const opts = { headers: { 'User-Agent': 'Elle/1.0' } };
    if (url.startsWith('https')) opts.agent = httpsAgent;
    mod.get(url, opts, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch(e) { reject(e); } });
    }).on('error', reject);
  });
}

function downloadFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(dest);
    let downloaded = 0, total = 0, lastTime = Date.now(), lastBytes = 0;

    const opts = { headers: { 'User-Agent': 'Elle/1.0' } };
    if (url.startsWith('https')) opts.agent = httpsAgent;
    mod.get(url, opts, res => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        file.close();
        fs.unlinkSync(dest);
        return downloadFile(res.headers.location, dest, onProgress).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      total = parseInt(res.headers['content-length'] || '0');
      res.on('data', chunk => {
        downloaded += chunk.length;
        file.write(chunk);
        const now = Date.now();
        if (now - lastTime > 600) {
          const speed = Math.round((downloaded - lastBytes) / ((now - lastTime) / 1000));
          lastTime = now; lastBytes = downloaded;
          onProgress(total ? Math.round(downloaded / total * 100) : 0, speed);
        }
      });
      res.on('end', () => { file.end(); setTimeout(resolve, 100); });
      res.on('error', err => { file.close(); reject(err); });
    }).on('error', reject);
  });
}

function downloadFileResumable(url, dest, resumeFrom, onProgress, abortFn) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'Elle/1.0' };
    if (resumeFrom > 0) headers['Range'] = `bytes=${resumeFrom}-`;
    const mod = url.startsWith('https') ? https : http;

    const reqOpts = { headers };
    if (url.startsWith('https')) reqOpts.agent = httpsAgent;
    const req = mod.get(url, reqOpts, res => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return downloadFileResumable(res.headers.location, dest, resumeFrom, onProgress, abortFn)
          .then(resolve).catch(reject);
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const contentLen = parseInt(res.headers['content-length'] || '0');
      const total = contentLen + resumeFrom;
      let downloaded = resumeFrom;
      let lastTime = Date.now(), lastBytes = resumeFrom;

      const file = fs.createWriteStream(dest, { flags: resumeFrom > 0 ? 'a' : 'w' });

      res.on('data', chunk => {
        if (abortFn && abortFn()) { req.destroy(); file.end(); return reject(new Error('Cancelled')); }
        downloaded += chunk.length;
        file.write(chunk);
        const now = Date.now();
        if (now - lastTime > 800) {
          const speed = Math.round((downloaded - lastBytes) / ((now - lastTime) / 1000));
          lastTime = now; lastBytes = downloaded;
          const pct = total ? Math.round(downloaded / total * 100) : 0;
          onProgress(pct, speed, downloaded, total);
        }
      });
      res.on('end', () => { file.end(); setTimeout(resolve, 100); });
      res.on('error', err => { file.close(); reject(err); });
    });
    req.on('error', reject);
  });
}

// ── llama.cpp engine ───────────────────────────────────────────────────────
const LLAMA_RELEASES = 'https://api.github.com/repos/ggml-org/llama.cpp/releases/latest';

function getLlamaExe() {
  return path.join(BIN_DIR, IS_WIN ? 'llama-server.exe' : 'llama-server');
}
function llamaExists() {
  try { return fs.statSync(getLlamaExe()).size > 1000; } catch { return false; }
}

function findRecursive(dir, name) {
  const found = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) found.push(...findRecursive(full, name));
      else if (e.name === name) found.push(full);
    }
  } catch {}
  return found;
}


// ── Inline ZIP extraction (no external deps) ──────────────────────────────
function extractZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    // Use system unzip on Linux/Mac, PowerShell on Windows
    let cmd, args;
    if (IS_WIN) {
      cmd  = 'powershell.exe';
      args = ['-NoProfile','-NonInteractive','-Command',
              `Expand-Archive -LiteralPath "${zipPath}" -DestinationPath "${destDir}" -Force`];
    } else {
      cmd  = 'unzip';
      args = ['-o', zipPath, '-d', destDir];
    }
    const proc = cp.spawn(cmd, args, { stdio: 'pipe' });
    proc.on('exit', code => code === 0 ? resolve() : reject(new Error(`Extraction failed (${code})`)));
    proc.on('error', reject);
  });
}

async function downloadEngine(onProgress) {
  onProgress({ status: 'Fetching latest llama.cpp release…', pct: 2 });
  let url;
  try {
    const rel = await fetchJSON(LLAMA_RELEASES);
    const assets = rel.assets || [];
    if (IS_WIN) {
      const a = assets.find(x => /llama-.*-bin-win-cuda.*x64.*\.zip$/i.test(x.name))
             || assets.find(x => /llama-.*-bin-win.*x64.*\.zip$/i.test(x.name))
             || assets.find(x => /llama-.*-bin-win.*\.zip$/i.test(x.name));
      url = a?.browser_download_url;
    } else if (IS_MAC) {
      const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
      const a = assets.find(x => new RegExp(`llama-.*-bin-macos-${arch}.*\\.zip`, 'i').test(x.name));
      url = a?.browser_download_url;
    } else {
      const a = assets.find(x => /llama-.*-bin-ubuntu.*x64.*\.zip$/i.test(x.name))
             || assets.find(x => /llama-.*-bin-linux.*x64.*\.zip$/i.test(x.name));
      url = a?.browser_download_url;
    }
  } catch(e) { log('GitHub API error: ' + e.message); }

  if (!url) throw new Error('Could not find llama.cpp release for this platform.\nCheck https://github.com/ggml-org/llama.cpp/releases');

  log('Downloading llama.cpp: ' + url);
  const zipPath = path.join(BIN_DIR, 'llama.zip');
  await downloadFile(url, zipPath, (pct, speed) => {
    onProgress({ status: `Downloading llama.cpp… ${pct}%`, pct: Math.min(90, pct), speed });
  });

  onProgress({ status: 'Extracting…', pct: 92 });
  // Inline extraction — supports zip files
  await extractZip(zipPath, BIN_DIR);
  try { fs.unlinkSync(zipPath); } catch {}

  const exeName = IS_WIN ? 'llama-server.exe' : 'llama-server';
  const found = findRecursive(BIN_DIR, exeName);
  if (!found.length) throw new Error('llama-server binary not found after extraction');

  const dst = getLlamaExe();
  if (found[0] !== dst) fs.copyFileSync(found[0], dst);
  if (!IS_WIN) fs.chmodSync(dst, 0o755);

  onProgress({ status: 'llama.cpp ready ✓', pct: 100 });
  log('Engine ready: ' + dst);
}

// ── Gemma 4 model catalog ──────────────────────────────────────────────────
const MODELS = [
  {
    id: 'gemma4-e2b-q4', name: 'Gemma 4 E2B',
    description: 'Edge 2B · fastest · any laptop · 4 GB RAM',
    paramSize: 'E2B', quantization: 'Q4_0', sizeGb: 1.4, ramGb: 4, recommended: true,
    filename: 'gemma-4-E2B_q4_0-it.gguf',
    hfRepo: 'google/gemma-4-E2B-it-qat-q4_0-gguf', hfFile: 'gemma-4-E2B_q4_0-it.gguf',
  },
  {
    id: 'gemma4-e2b-q8', name: 'Gemma 4 E2B (Q8)',
    description: 'Edge 2B · Q8 higher quality · 6 GB RAM',
    paramSize: 'E2B', quantization: 'Q8_0', sizeGb: 2.4, ramGb: 6, recommended: false,
    filename: 'gemma-4-E2B-it-Q8_0.gguf',
    hfRepo: 'unsloth/gemma-4-E2B-it-GGUF', hfFile: 'gemma-4-E2B-it-Q8_0.gguf',
  },
  {
    id: 'gemma4-e4b-q4', name: 'Gemma 4 E4B',
    description: 'Edge 4B · great quality · 6 GB RAM',
    paramSize: 'E4B', quantization: 'Q4_0', sizeGb: 2.6, ramGb: 6, recommended: true,
    filename: 'gemma-4-E4B_q4_0-it.gguf',
    hfRepo: 'google/gemma-4-E4B-it-qat-q4_0-gguf', hfFile: 'gemma-4-E4B_q4_0-it.gguf',
  },
  {
    id: 'gemma4-12b-q4', name: 'Gemma 4 12B',
    description: 'Full 12B · strong reasoning & coding · 12 GB RAM',
    paramSize: '12B', quantization: 'Q4_0', sizeGb: 7.2, ramGb: 12, recommended: false,
    filename: 'gemma-4-12b-it-qat-q4_0.gguf',
    hfRepo: 'google/gemma-4-12B-it-qat-q4_0-gguf', hfFile: 'gemma-4-12b-it-qat-q4_0.gguf',
  },
  {
    id: 'gemma4-27b-q4', name: 'Gemma 4 27B',
    description: 'Full 27B · multimodal · vision + text · 24 GB RAM',
    paramSize: '27B', quantization: 'Q4_0', sizeGb: 16.0, ramGb: 24, recommended: false,
    filename: 'gemma-4-27B-it-Q4_K_M.gguf',
    hfRepo: 'unsloth/gemma-4-27B-it-GGUF', hfFile: 'gemma-4-27B-it-Q4_K_M.gguf',
  },
  // ── TinyLlama ──────────────────────────────────────────────────────────
  {
    id: 'tinyllama-1b-q4', name: 'TinyLlama 1.1B',
    description: 'Ultra-fast 1.1B · ~600 MB · runs on any machine · 2 GB RAM',
    paramSize: '1.1B', quantization: 'Q4_K_M', sizeGb: 0.6, ramGb: 2, recommended: false,
    filename: 'tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf',
    hfRepo: 'TheBloke/TinyLlama-1.1B-Chat-v1.0-GGUF', hfFile: 'tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf',
  },
];

function modelPath(m) { return path.join(MODELS_DIR, m.filename); }
function isInstalled(m) {
  try { return fs.statSync(modelPath(m)).size > 1_000_000; } catch { return false; }
}
function hfUrl(repo, file) {
  return `https://huggingface.co/${repo}/resolve/main/${file}`;
}

const activeDownloads = new Map(); // modelId → { cancelled }

async function downloadModel(modelId, onProgress) {
  const m = MODELS.find(x => x.id === modelId);
  if (!m) throw new Error('Unknown model: ' + modelId);

  const dest = modelPath(m);
  const tmp  = dest + '.tmp';
  const url  = hfUrl(m.hfRepo, m.hfFile);

  let resumeFrom = 0;
  if (fs.existsSync(tmp)) {
    resumeFrom = fs.statSync(tmp).size;
    if (resumeFrom > 0) log(`Resuming from ${resumeFrom} bytes`);
  }

  log(`Downloading ${m.name} from ${url}`);
  onProgress({ modelId, status: 'connecting', pct: 0, speed: 0, pullStatus: 'Connecting to Hugging Face…' });

  activeDownloads.set(modelId, { cancelled: false });

  await downloadFileResumable(url, tmp, resumeFrom, (pct, speed, dl, total) => {
    onProgress({ modelId, status: 'downloading', pct, speed, downloadedBytes: dl, totalBytes: total,
      pullStatus: `${pct}% — ${(speed / 1e6).toFixed(1)} MB/s` });
  }, () => activeDownloads.get(modelId)?.cancelled);

  fs.renameSync(tmp, dest);
  activeDownloads.delete(modelId);
  onProgress({ modelId, status: 'complete', pct: 100, speed: 0, pullStatus: 'Complete ✓' });
  log(`Saved: ${dest}`);
}

// ── llama-server lifecycle ─────────────────────────────────────────────────
async function startServer(modelId, onLog) {
  const m = MODELS.find(x => x.id === modelId);
  if (!m) throw new Error('Unknown model');
  if (!isInstalled(m)) throw new Error('Model not installed');
  if (!llamaExists()) throw new Error('llama.cpp engine not installed');

  await stopServer();

  const ngl  = detectGPU();
  // Context size: TinyLlama is capped at 2048, Gemma 4 supports 8192
  const ctxSize = m.id.startsWith('tinyllama') ? 2048 : 8192;
  const args = [
    '-m', modelPath(m),
    '--port', String(llamaPort),
    '--host', '127.0.0.1',
    '-c', String(ctxSize),
    '--jinja',      // required for Gemma 4 / ChatML chat templates
    '-ngl', String(ngl),
    '-np', '1',
  ];

  log(`Starting: ${getLlamaExe()} with ${m.name} (ngl=${ngl})`);
  onLog?.('Loading ' + m.name + '…');

  llamaProc = cp.spawn(getLlamaExe(), args, { stdio: ['ignore', 'pipe', 'pipe'] });

  function handleLlamaOutput(data, stream) {
    data.toString().split('\n').forEach(line => {
      line = line.trim();
      if (!line) return;
      log(`[llama-${stream}] ` + line);
      // Forward meaningful lines to UI
      if (line.match(/load|tensor|layer|model|server|listen|ready|error|warn/i)) {
        mainWindow?.webContents.send('server-log', line);
      }
      if (!currentModel && (line.includes('listening') || line.includes('server started'))) {
        currentModel = modelId;
        onLog?.('Ready!');
        mainWindow?.webContents.send('model-loaded', { modelId });
      }
    });
  }

  llamaProc.stdout.on('data', data => handleLlamaOutput(data, 'out'));
  llamaProc.stderr.on('data', data => handleLlamaOutput(data, 'err'));
  llamaProc.on('exit', code => {
    log(`llama-server exited (${code})`);
    llamaProc = null; currentModel = null;
    mainWindow?.webContents.send('model-unloaded');
  });

  // Wait up to 300s for server (CPU loading can be slow)
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    try {
      await new Promise((res, rej) => {
        http.get(`http://127.0.0.1:${llamaPort}/health`, r => { r.resume(); res(); }).on('error', rej);
      });
      return;
    } catch { await new Promise(r => setTimeout(r, 1000)); }
  }
  throw new Error('Model load timed out');
}

async function stopServer() {
  if (!llamaProc) return;
  return new Promise(resolve => {
    llamaProc.once('exit', resolve);
    try {
      if (IS_WIN) cp.exec(`taskkill /pid ${llamaProc.pid} /T /F`);
      else llamaProc.kill('SIGTERM');
    } catch {}
    setTimeout(resolve, 4000);
  });
}

function detectGPU() {
  if (IS_MAC && process.arch === 'arm64') return 999;
  if (IS_WIN) {
    try {
      cp.execSync('nvidia-smi', { timeout: 2000, stdio: 'ignore' });
      return 999;
    } catch {}
    try {
      cp.execSync('rocm-smi', { timeout: 2000, stdio: 'ignore' });
      return 999;
    } catch {}
  }
  return 0;
}

// ── Chat (streaming to renderer via IPC events) ────────────────────────────
function chatCompletion(messages, options) {
  const body = JSON.stringify({
    model: 'gemma4',
    messages,
    temperature: options.temperature ?? 0.7,
    max_tokens:  options.maxTokens   ?? 2048,
    stream: true,
  });
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: llamaPort,
      path: '/v1/chat/completions', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, httpRes => resolve(httpRes));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── Settings ───────────────────────────────────────────────────────────────
const SETTINGS_PATH = path.join(USER_DATA, 'settings.json');
const DEFAULT_SETTINGS = {
  theme: 'dark', temperature: 0.7, maxTokens: 2048, gpuEnabled: true,
  systemPrompt: 'You are Elle, a helpful AI assistant powered by Gemma 4 (Google DeepMind, Apache 2.0).',
  lastModelId: null,
};

function getSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) }; }
  catch { return { ...DEFAULT_SETTINGS }; }
}
function saveSettings(s) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify({ ...getSettings(), ...s }, null, 2));
}

// ── IPC ────────────────────────────────────────────────────────────────────
function registerIPC() {

  ipcMain.handle('get-system-info', () => ({
    platform: process.platform, arch: process.arch,
    ram: { total: os.totalmem(), free: os.freemem() },
    modelsDir: MODELS_DIR,
    llamaExists: llamaExists(),
    llamaPort,
    currentModelId: currentModel,
    modelsList: MODELS.map(m => ({ ...m, installed: isInstalled(m), path: modelPath(m) })),
  }));

  ipcMain.handle('download-engine', async () => {
    await downloadEngine(p => mainWindow?.webContents.send('engine-progress', p));
    return { ok: true };
  });

  ipcMain.handle('download-model', async (_, modelId) => {
    await downloadModel(modelId, p => mainWindow?.webContents.send('model-download-progress', p));
    return { ok: true };
  });

  ipcMain.handle('cancel-download', async (_, modelId) => {
    const d = activeDownloads.get(modelId);
    if (d) d.cancelled = true;
    return { ok: true };
  });

  ipcMain.handle('delete-model', async (_, modelId) => {
    const m = MODELS.find(x => x.id === modelId);
    if (!m) return { ok: false };
    try { fs.unlinkSync(modelPath(m)); } catch {}
    return { ok: true };
  });

  ipcMain.handle('start-model', async (_, modelId) => {
    await startServer(modelId, msg => mainWindow?.webContents.send('server-log', msg));
    return { ok: true };
  });

  ipcMain.handle('stop-model', async () => {
    await stopServer();
    return { ok: true };
  });

  // Fire-and-forget: use ipcMain.on so the IPC channel is freed immediately
  // Token events flow independently via webContents.send without blocking the renderer
  ipcMain.on('chat-start', async (event, { messages, options, chatId }) => {
    if (!currentModel) {
      mainWindow?.webContents.send('chat-error', { chatId, error: 'No model loaded. Please start a model first.' });
      mainWindow?.webContents.send('chat-done', { chatId });
      return;
    }
    try {
      // Cap max_tokens for small-context models like TinyLlama
      const m = MODELS.find(x => x.id === currentModel);
      if (m?.id.startsWith('tinyllama') && (options.maxTokens ?? 2048) > 512) {
        options = { ...options, maxTokens: 512 };
      }
      const res = await chatCompletion(messages, options);
      let buf = '';
      // Batch tokens: accumulate deltas for one frame (~16 ms) before sending
      // a single IPC event. This prevents flooding the renderer's event queue
      // with one message per token and eliminates mid-stream UI stutters.
      let pendingDelta = '';
      let flushTimer = null;
      const flushTokens = () => {
        flushTimer = null;
        if (pendingDelta) {
          mainWindow?.webContents.send('chat-token', { chatId, delta: pendingDelta });
          pendingDelta = '';
        }
      };
      res.on('data', chunk => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const t = line.replace(/^data:\s*/, '').trim();
          if (!t || t === '[DONE]') continue;
          try {
            const delta = JSON.parse(t).choices?.[0]?.delta?.content ?? '';
            if (delta) {
              pendingDelta += delta;
              if (!flushTimer) flushTimer = setTimeout(flushTokens, 16);
            }
          } catch {}
        }
      });
      await new Promise((done, rej) => {
        res.on('end', () => { if (flushTimer) { clearTimeout(flushTimer); flushTokens(); } done(); });
        res.on('error', rej);
      });
    } catch(e) {
      mainWindow?.webContents.send('chat-error', { chatId, error: e.message });
    }
    mainWindow?.webContents.send('chat-done', { chatId });
  });

  ipcMain.handle('abort-chat', () => { return { ok: true }; });

  ipcMain.handle('get-settings', () => getSettings());
  ipcMain.handle('set-settings', (_, s) => { saveSettings(s); return { ok: true }; });

  ipcMain.handle('open-models-folder', () => shell.openPath(MODELS_DIR));
  ipcMain.handle('open-log',           () => shell.openPath(LOG_PATH));

  ipcMain.on('window-minimize', () => mainWindow?.minimize());
  ipcMain.on('window-maximize', () => mainWindow?.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize());
  ipcMain.on('window-close',    async () => { await stopServer(); app.quit(); });
}

// ── Window ─────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200, height: 800, minWidth: 920, minHeight: 620,
    frame: false,
    backgroundColor: '#111113',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

// ── App lifecycle ──────────────────────────────────────────────────────────
app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  registerIPC();
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', async () => {
  await stopServer();
  if (!IS_MAC) app.quit();
});

app.on('before-quit', async () => { await stopServer(); });
process.on('uncaughtException', e => log('Uncaught: ' + e.stack));
