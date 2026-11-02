'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme } = require('electron');
const { createBinding } = require('../binding');
const { describeCapabilities, setCapabilityEnabled } = require('../capabilities');
const { IMAGE_EXTENSIONS, ImageTokens } = require('../images');
const { loadConfig, requireApiKey } = require('../config');
const { resolveCoreLibrary, resolveWorker, workerDiagnostic } = require('../runtime-paths');
const { SessionManager } = require('../session-manager');
const { SessionRegistry } = require('../session-registry');

let window = null;
let manager = null;
let loadedConfig = null;
let bootError = null;
const diagnostics = [];
const imageTokens = new ImageTokens();
let rendererReady = false;
let shuttingDown = false;
const pendingMessages = [];
const sidebarBackground = Object.freeze({
  dark: '#0e0e0e',
  light: '#ededed',
});

function post(message) {
  if (rendererReady && window && !window.isDestroyed()) {
    window.webContents.send('mako:message', message);
  } else {
    pendingMessages.push(message);
  }
}

function postState(state) {
  post({ type: 'state', ...state });
}

function postNotice(message) {
  post({ type: 'notice', message });
}

function requireSession() {
  if (!manager) {
    throw new Error('engine is not ready');
  }
  return manager.current();
}

function requireManager() {
  if (!manager) {
    throw new Error('engine is not ready');
  }
  return manager;
}

function postDiagnostic(diagnostic) {
  diagnostics.push(diagnostic);
  post({ type: 'diagnostic', ...diagnostic });
}

function runtimeSearch() {
  return { resourcesPath: app.isPackaged ? process.resourcesPath : null };
}

function boot() {
  try {
    const userDataDir = app.getPath('userData');
    const loaded = loadConfig({ userDataDir });
    requireApiKey(loaded.apiKey);
    loadedConfig = loaded;

    const library = resolveCoreLibrary(runtimeSearch());
    if (!library.path) {
      throw new Error(`找不到 libmako_core；已尝试：${library.tried.join('、')}`);
    }
    const worker = resolveWorker(runtimeSearch());
    console.log(`mako: core library ${library.path}`);
    console.log(`mako: worker ${worker.path || '(not found)'}`);
    const missingWorker = workerDiagnostic(worker);
    if (missingWorker) {
      postDiagnostic(missingWorker);
    }

    const binding = createBinding({ libraryPath: library.path });
    const registry = new SessionRegistry({ userDataDir, defaultTaskdir: loaded.config.taskdir });
    manager = new SessionManager({
      binding,
      loaded,
      registry,
      workerPath: worker.path,
      post,
    });
    manager.boot();
  } catch (err) {
    if (manager) {
      try {
        manager.closeSession();
      } catch (_cleanupError) {}
      manager = null;
    }
    bootError = err.message;
    postState({ phase: 'fatal', status: null });
    postNotice(err.message);
  }
}

function handle(channel, action) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const result = await action(...args);
      return result && typeof result === 'object' && 'ok' in result ? result : { ok: true, ...result };
    } catch (err) {
      postNotice(err.message);
      return { ok: false, message: err.message };
    }
  });
}

function registerIpc() {
  ipcMain.on('mako:window-theme', (_event, theme) => {
    if (!window || window.isDestroyed()) {
      return;
    }
    const backgroundColor =
      theme === 'light' ? sidebarBackground.light : sidebarBackground.dark;
    window.setBackgroundColor(backgroundColor);
  });

  ipcMain.handle('mako:submit', (_event, text, imageTokenList) => {
    try {
      const images = imageTokens.take(imageTokenList);
      requireSession().startTurn(text, images).catch((err) => postNotice(err.message));
      return { ok: true };
    } catch (err) {
      postNotice(err.message);
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:decide', (_event, callId, decision) => {
    try {
      requireSession().decide(callId, decision);
      return { ok: true };
    } catch (err) {
      postNotice(err.message);
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:cancel', () => {
    try {
      requireSession().cancel();
      return { ok: true };
    } catch (err) {
      postNotice(err.message);
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:resume', () => {
    try {
      requireSession().resume().catch((err) => postNotice(err.message));
      return { ok: true };
    } catch (err) {
      postNotice(err.message);
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:state', () => (manager && manager.session ? manager.session.snapshot() : null));

  handle('mako:steer', (text) => {
    const result = requireSession().steer(text);
    post({ type: 'steer', text: typeof text === 'string' ? text.trim() : '', ...result });
    return { ok: result.outcome !== 'rejected', ...result };
  });
  handle('mako:enqueue', (text) => requireSession().enqueue(text));
  handle('mako:cancel-queued', (id) => requireSession().cancelQueued(id));
  handle('mako:pick-images', () => pickImages());
  handle('mako:discard-image', (token) => {
    imageTokens.discard(token);
    return { ok: true };
  });
  handle('mako:capabilities-get', () => capabilitiesView());
  handle('mako:capabilities-set', (target, enabled) => {
    if (!loadedConfig) {
      return { ok: false, message: '配置未加载' };
    }
    setCapabilityEnabled(loadedConfig.configPath, target, enabled);
    // 写回共享配置后重读，保证 core 拿到的就是文件里的状态（单一配置源）。
    loadedConfig = loadConfig({ userDataDir: app.getPath('userData') });
    const current = requireManager();
    current.updateLoaded(loadedConfig);
    const applied = current.reconfigure();
    post({ type: 'capabilities', ...capabilitiesView() });
    return { ok: applied.ok !== false, applied: Boolean(applied.applied), message: applied.message };
  });
  handle('mako:sessions-list', () => requireManager().list());
  handle('mako:sessions-create', (name) => requireManager().create(name));
  handle('mako:sessions-activate', (id) => requireManager().activate(id));
  handle('mako:sessions-approval', (id, mode) => requireManager().setApprovalMode(id, mode));
}

function capabilitiesView() {
  if (!loadedConfig) {
    return { ok: false, message: '配置未加载' };
  }
  return describeCapabilities(loadedConfig.config);
}

function thumbnailFor(filePath) {
  try {
    const image = nativeImage.createFromPath(filePath);
    return image.isEmpty() ? '' : image.resize({ width: 160 }).toDataURL();
  } catch (_err) {
    return '';
  }
}

async function pickImages() {
  if (!loadedConfig || !loadedConfig.config.image_support) {
    return { ok: false, message: '当前配置未开启图片输入：请在 ~/.mako/mako.config.json 设置 "image_support": true（模型需支持图片）' };
  }
  const result = await dialog.showOpenDialog(window, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: [...IMAGE_EXTENSIONS] }],
  });
  if (result.canceled) {
    return { images: [] };
  }
  const images = result.filePaths.map((filePath) => {
    const { token, mime } = imageTokens.register(filePath);
    let size = 0;
    try {
      size = fs.statSync(filePath).size;
    } catch (_err) {}
    return { token, mime, size, name: path.basename(filePath), thumbnail: thumbnailFor(filePath) };
  });
  return { images };
}

function replayCurrentState() {
  if (manager) {
    const current = manager.session ? manager.session.snapshot() : { phase: 'fatal', status: null };
    postState(current);
    manager.publishSessions();
  } else {
    postState({ phase: 'fatal', status: null });
    if (bootError) {
      postNotice(bootError);
    }
  }
  for (const diagnostic of diagnostics) {
    post({ type: 'diagnostic', ...diagnostic });
  }
}

function createWindow() {
  const macWindowOptions =
    process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 16, y: 16 },
        }
      : {};
  window = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    backgroundColor: nativeTheme.shouldUseDarkColors
      ? sidebarBackground.dark
      : sidebarBackground.light,
    title: 'mako',
    ...macWindowOptions,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('did-finish-load', () => {
    const hadPending = pendingMessages.length > 0;
    rendererReady = true;
    for (const message of pendingMessages.splice(0)) {
      window.webContents.send('mako:message', message);
    }
    if (!hadPending) {
      replayCurrentState();
    }
  });
  window.on('closed', () => {
    window = null;
    rendererReady = false;
  });
  if (process.env.ELECTRON_RENDERER_URL) {
    window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

function showWindow() {
  if (window) {
    if (window.isMinimized()) {
      window.restore();
    }
    window.focus();
    return;
  }
  createWindow();
}

function quitAfterCleanup() {
  const current = manager;
  manager = null;
  if (!current) {
    app.quit();
    return;
  }
  current
    .shutdown()
    .catch((err) => {
      console.error('shutdown failed:', err.message);
    })
    .finally(() => app.quit());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    registerIpc();
    createWindow();
    boot();
    app.on('activate', showWindow);
  });

  app.on('before-quit', (event) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    event.preventDefault();
    quitAfterCleanup();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
