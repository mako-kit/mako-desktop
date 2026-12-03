'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
} = require('electron');
const { createBinding } = require('../binding');
const { describeCapabilities } = require('../capabilities');
const { defaultConfigPath, loadConfig } = require('../config');
const { createCredentials } = require('../credentials');
const { IMAGE_EXTENSIONS, ImageTokens } = require('../images');
const { RuntimeController, RUNTIME_STATES } = require('../runtime');
const { defaultDevRoots, inspectCoreLibrary, resolveCoreLibrary } = require('../runtime-paths');
const { SessionManager } = require('../session-manager');
const { SessionRegistry } = require('../session-registry');
const { artifactLinks, externalArtifactUrl } = require('../renderer/lib/artifact-links.mjs');

let window = null;
let controller = null;
const imageTokens = new ImageTokens();
let rendererReady = false;
let shuttingDown = false;
const pendingMessages = [];
const openableArtifacts = new Set();
const sidebarBackground = Object.freeze({
  dark: '#22282b',
  light: '#ffffff',
});

function post(message) {
  if (message.type === 'session-switched') openableArtifacts.clear();
  if (message.type === 'event') {
    const event = message.envelope?.event;
    const text = event?.type === 'text' ? event.text : event?.type === 'done' ? event.answer : '';
    for (const artifact of artifactLinks(text)) {
      const url = externalArtifactUrl(artifact.url);
      if (url) openableArtifacts.add(url);
    }
  }
  if (rendererReady && window && !window.isDestroyed()) {
    window.webContents.send('mako:message', message);
  } else {
    pendingMessages.push(message);
  }
}

function safeNotice(err) {
  const message = err && err.message ? err.message : String(err);
  if (controller) {
    controller.notice(message);
  } else {
    post({ type: 'notice', message });
  }
}

function requireManager() {
  const manager = controller?.getManager();
  if (!manager) {
    throw new Error('engine is not ready');
  }
  return manager;
}

function requireSession() {
  return requireManager().current();
}

function runtimeSearch() {
  if (app.isPackaged) return { resourcesPath: process.resourcesPath };
  return { devRoots: defaultDevRoots({ cwd: app.getAppPath() }) };
}

function loadDesktopCore({ libraryPath }) {
  const core = inspectCoreLibrary(libraryPath, runtimeSearch());
  try {
    const binding = createBinding({ libraryPath: core.path });
    console.info('[mako] Core loaded', JSON.stringify(core));
    return binding;
  } catch (err) {
    throw new Error(`无法加载 Core ${core.path}：${err.message}`);
  }
}

function createRuntimeController() {
  const userDataDir = app.getPath('userData');
  return new RuntimeController({
    userDataDir,
    configPath: defaultConfigPath(userDataDir),
    credentials: createCredentials({ userDataDir, safeStorage }),
    loadConfig,
    createBinding: loadDesktopCore,
    SessionManager,
    SessionRegistry,
    resolveCoreLibrary,
    emit: post,
    runtimeSearch,
  });
}

function boot() {
  try {
    controller.boot();
  } catch (err) {
    const message = controller?.safe(err.message) || String(err.message);
    post({
      type: 'state',
      phase: 'fatal',
      runtimeState: RUNTIME_STATES.RUNTIME_FATAL,
      runtimeStale: false,
      startupIssue: { kind: RUNTIME_STATES.RUNTIME_FATAL, message },
    });
    post({ type: 'notice', message });
  }
}

function handle(channel, action) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const result = await action(...args);
      return result && typeof result === 'object' && 'ok' in result ? result : { ok: true, ...result };
    } catch (err) {
      safeNotice(err);
      return { ok: false, message: controller?.safe(err.message) || String(err.message) };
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

  handle('mako:submit', async (text, imageTokenList) => {
    const runtime = controller.ensureRuntimeForSubmit();
    if (!runtime.ok) {
      return runtime;
    }
    const session = requireSession();
    const images = imageTokens.take(imageTokenList);
    Promise.resolve(session.startTurn(text, images)).catch(safeNotice);
    return { ok: true };
  });

  handle('mako:decide', (callId, decision) => {
    requireSession().decide(callId, decision);
    return { ok: true };
  });
  handle('mako:cancel', () => {
    requireSession().cancel();
    return { ok: true };
  });
  handle('mako:resume', () => {
    Promise.resolve(requireSession().resume()).catch(safeNotice);
    return { ok: true };
  });

  ipcMain.handle('mako:state', () => controller.state());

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
  handle('mako:open-artifact', async (url) => {
    const target = externalArtifactUrl(url);
    if (!target || !openableArtifacts.has(target)) throw new Error('无法打开此产物链接');
    await shell.openExternal(target);
    return { ok: true };
  });
  handle('mako:capabilities-get', () => capabilitiesView());
  handle('mako:capabilities-set', (target, enabled) => {
    const result = controller.setCapabilityEnabled(target, enabled);
    post({ type: 'capabilities', ...capabilitiesView() });
    return result;
  });
  handle('mako:sessions-list', () => requireManager().list());
  handle('mako:sessions-create', (name) => requireManager().create(name));
  handle('mako:sessions-activate', (id) => requireManager().activate(id));
  handle('mako:sessions-approval', (id, mode) => requireManager().setApprovalMode(id, mode));

  handle('mako:model-access-get', () => controller.getModelAccess());
  handle('mako:model-access-test', (payload) => controller.testModelAccess(payload));
  handle('mako:model-access-save', (payload) => controller.saveModelAccess(payload));
  handle('mako:model-access-retry', () => controller.retryModelAccess());
  handle('mako:model-access-reveal', (target) => revealModelAccess(target));
  handle('mako:model-connections-list', () => controller.getModelConnections());
  handle('mako:model-connections-read-credential', (id) => controller.getModelCredential(id));
  handle('mako:model-connections-save', (payload) => controller.saveModelConnection(payload));
  handle('mako:model-connections-delete', (id) => controller.deleteModelConnection(id));
  handle('mako:model-connections-set-current', (id) => controller.setCurrentModelConnection(id));
  handle('mako:model-connections-delete-credential', (id) => controller.deleteModelCredential(id));
  handle('mako:model-connections-fetch-models', (payload) => controller.fetchModels(payload));
  handle('mako:sessions-model-settings', (payload) => controller.setSessionModelSettings(payload));
}

function capabilitiesView() {
  const loaded = controller?.getLoadedConfig();
  if (!loaded) {
    return { ok: false, message: '配置未加载' };
  }
  return describeCapabilities(loaded.config);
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
  const loaded = controller?.getLoadedConfig();
  if (!loaded || !loaded.config.image_support) {
    const configPath = loaded?.configPath || controller?.configPath || '本应用配置文件';
    return { ok: false, message: `当前配置未开启图片输入：请在 ${configPath} 设置 "image_support": true（模型需支持图片）` };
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

async function revealModelAccess(target) {
  const filePath = controller.revealTarget(target);
  if (!filePath) {
    return { ok: false, message: '未知的配置路径' };
  }
  if (fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
    return { ok: true };
  }
  const error = await shell.openPath(path.dirname(filePath));
  return error ? { ok: false, message: controller.safe(error) } : { ok: true };
}

function replayCurrentState() {
  if (controller) {
    controller.replay();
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
  if (!window) {
    createWindow();
  }
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
  window.focus();
}

function quitAfterCleanup() {
  const current = controller;
  controller = null;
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

if (process.argv.includes('--check-core')) {
  try {
    const library = resolveCoreLibrary(runtimeSearch());
    if (!library.path) throw new Error(`找不到 libmako_core；已尝试：${library.tried.join('、')}`);
    loadDesktopCore({ libraryPath: library.path });
    app.exit(0);
  } catch (err) {
    console.error('[mako] Core check failed', err.message);
    app.exit(1);
  }
} else if (!app.requestSingleInstanceLock()) {
  console.warn(
    '[mako] 已有实例正在运行；已请求激活现有窗口。若要运行当前代码，请先退出已有实例后重试。',
  );
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady()
    .then(() => {
      controller = createRuntimeController();
      registerIpc();
      createWindow();
      boot();
      app.on('activate', showWindow);
    })
    .catch((err) => {
      const message = err && err.message ? err.message : String(err);
      console.error(`[mako] 启动失败：${message}`);
      app.exit(1);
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
