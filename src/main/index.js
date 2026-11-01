'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
const { createBinding } = require('../binding');
const { loadConfig, toCoreConfig, requireApiKey } = require('../config');
const { Session } = require('../session');

let window = null;
let session = null;
let bootError = null;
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
  if (!session) {
    throw new Error('engine is not ready');
  }
  return session;
}

function boot() {
  try {
    const loaded = loadConfig({ userDataDir: app.getPath('userData') });
    requireApiKey(loaded.apiKey);
    const config = toCoreConfig(loaded.config);
    const binding = createBinding();
    session = new Session({
      binding,
      config,
      onEvent: (envelope) => post({ type: 'event', envelope }),
      onState: postState,
      onNotice: postNotice,
    });
    session.open();
  } catch (err) {
    if (session) {
      try {
        session.dispose();
      } catch (_cleanupError) {}
      session = null;
    }
    bootError = err.message;
    postState({ phase: 'fatal', status: null });
    postNotice(err.message);
  }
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

  ipcMain.handle('mako:submit', (_event, text) => {
    try {
      requireSession().startTurn(text).catch((err) => postNotice(err.message));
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

  ipcMain.handle('mako:state', () => (session ? session.snapshot() : null));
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
    if (!hadPending && session) {
      postState(session.snapshot());
    } else if (!hadPending && bootError) {
      postState({ phase: 'fatal', status: null });
      postNotice(bootError);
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
  postState(session ? session.snapshot() : { phase: 'fatal', status: null });
  if (!session && bootError) {
    postNotice(bootError);
  }
}

function quitAfterCleanup() {
  const current = session;
  session = null;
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
