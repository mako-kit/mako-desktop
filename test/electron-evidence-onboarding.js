'use strict';

// V1.1 实机证据：真实 Electron + 生产 renderer/preload + 真实 libmako_core + worker + 本地 fake endpoint。
// 链路：无凭证启动 → 打开模型面板 → 测试连接 → 保存 config/auth → 重试重建运行时 → 提交一轮 → done。
// 运行：npm run build && npm run evidence:onboarding
// 声明：本证据的 key 是 fixed fake key，endpoint 是本地 fake server，不冒充真实 provider。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { createBinding } = require('../src/binding');
const { loadConfig } = require('../src/config');
const { createCredentials } = require('../src/credentials');
const { ImageTokens } = require('../src/images');
const { RuntimeController } = require('../src/runtime');
const { resolveCoreLibrary, resolveWorker, workerDiagnostic } = require('../src/runtime-paths');
const { SessionManager } = require('../src/session-manager');
const { SessionRegistry } = require('../src/session-registry');
const { startFakeModel, textReply } = require('./fake-model-server');

const RENDERER_PATH = path.join(__dirname, '..', 'out', 'renderer', 'index.html');
const PRELOAD_PATH = path.join(__dirname, '..', 'out', 'preload', 'index.js');
const EVIDENCE_DIR = path.join(__dirname, '..', 'docs', '交换区-不提交');
const FAKE_API_KEY = 'evidence-local-fake-key';

const log = [];
let win = null;
let rendererReady = false;
const pending = [];
let controller = null;
let ambientKey;
let hadAmbientKey = false;

function record(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  log.push(stamped);
  console.log(stamped);
}

function post(message) {
  if (message.type === 'event') {
    const event = message.envelope.event;
    const extra =
      event.type === 'done'
        ? ` "${event.answer}"`
        : event.type === 'error'
          ? ` "${event.message}"`
          : '';
    record(`  event: ${event.type}${extra}`);
  } else if (message.type !== 'sessions') {
    record(`  push: ${message.type}`);
  }
  if (rendererReady && win && !win.isDestroyed()) {
    win.webContents.send('mako:message', message);
  } else {
    pending.push(message);
  }
}

function ambientKeyRestored() {
  const present = Object.prototype.hasOwnProperty.call(process.env, 'MAKO_API_KEY');
  return hadAmbientKey ? present && process.env.MAKO_API_KEY === ambientKey : !present;
}

function handle(channel, action) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const result = await action(...args);
      return result && typeof result === 'object' && 'ok' in result
        ? result
        : { ok: true, ...result };
    } catch (err) {
      post({ type: 'notice', message: err.message });
      return { ok: false, message: err.message };
    }
  });
}

function requireManager() {
  const manager = controller?.getManager();
  if (!manager) {
    throw new Error('engine is not ready');
  }
  return manager;
}

// 与 src/main/index.js 同形的 IPC；证据脚本不依赖 app 单例/userData 生命周期。
function registerIpc() {
  const imageTokens = new ImageTokens();
  ipcMain.on('mako:window-theme', () => {});
  handle('mako:submit', (text, tokens) => {
    const runtime = controller.ensureRuntimeForSubmit();
    if (!runtime.ok) {
      return runtime;
    }
    const images = imageTokens.take(tokens);
    Promise.resolve(requireManager().current().startTurn(text, images)).catch((err) =>
      post({ type: 'notice', message: err.message }),
    );
    return { ok: true };
  });
  handle('mako:decide', (callId, decision) => {
    requireManager().current().decide(callId, decision);
    return { ok: true };
  });
  handle('mako:cancel', () => {
    requireManager().current().cancel();
    return { ok: true };
  });
  handle('mako:resume', () => {
    Promise.resolve(requireManager().current().resume()).catch((err) =>
      post({ type: 'notice', message: err.message }),
    );
    return { ok: true };
  });
  ipcMain.handle('mako:state', () => controller.state());
  handle('mako:steer', (text) => {
    const result = requireManager().current().steer(text);
    post({ type: 'steer', text: text.trim(), ...result });
    return { ok: result.outcome !== 'rejected', ...result };
  });
  handle('mako:enqueue', (text) => requireManager().current().enqueue(text));
  handle('mako:cancel-queued', (id) => requireManager().current().cancelQueued(id));
  handle('mako:pick-images', () => ({ ok: true, images: [] }));
  handle('mako:discard-image', () => ({ ok: true }));
  handle('mako:capabilities-get', () => {
    const loaded = controller.getLoadedConfig();
    if (!loaded) {
      return { ok: false, message: '配置未加载' };
    }
    return {
      imageSupport: Boolean(loaded.config.image_support),
      mcpServers: loaded.config.mcp_servers || [],
      skill: null,
    };
  });
  handle('mako:capabilities-set', () => ({
    ok: false,
    message: 'evidence: read-only',
  }));
  handle('mako:sessions-list', () => {
    const manager = controller.getManager();
    return manager
      ? manager.list()
      : { activeId: null, sessions: [], pendingReconfigure: false };
  });
  handle('mako:sessions-create', (name) => requireManager().create(name));
  handle('mako:sessions-activate', (id) => requireManager().activate(id));
  handle('mako:sessions-approval', (id, mode) => requireManager().setApprovalMode(id, mode));
  handle('mako:model-access-get', () => controller.getModelAccess());
  handle('mako:model-access-test', (payload) => controller.testModelAccess(payload));
  handle('mako:model-access-save', (payload) => controller.saveModelAccess(payload));
  handle('mako:model-access-retry', () => controller.retryModelAccess());
  handle('mako:model-access-reveal', () => ({ ok: true }));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const js = (expression) => win.webContents.executeJavaScript(expression, true);

async function until(expression, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await js(expression)) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for renderer: ${expression}`);
    }
    await delay(20);
  }
}

async function capture(name) {
  await delay(150);
  const target = path.join(EVIDENCE_DIR, name);
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(target, (await win.webContents.capturePage()).toPNG());
  record(`screenshot ${target}`);
}

async function fill(selector, value) {
  await js(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    const proto = input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
}

function loadRenderer() {
  return new Promise((resolve, reject) => {
    win = new BrowserWindow({
      width: 1100,
      height: 820,
      show: false,
      focusable: false,
      skipTaskbar: true,
      paintWhenInitiallyHidden: true,
      title: 'mako onboarding evidence',
      webPreferences: {
        preload: PRELOAD_PATH,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.on('did-finish-load', () => {
      rendererReady = true;
      for (const message of pending.splice(0)) {
        win.webContents.send('mako:message', message);
      }
      resolve();
    });
    win.webContents.on('did-fail-load', (_event, code, description) =>
      reject(new Error(`renderer failed: ${code} ${description}`)),
    );
    win.loadFile(RENDERER_PATH);
  });
}

function writeConfig(configPath, root, baseUrl) {
  const config = {
    base_url: baseUrl,
    model: 'fake-model',
    taskdir: path.join(root, 'task'),
    workspace: path.join(root, 'workspace'),
    mcp_servers: [],
    skill_dir: '',
    skill_enabled: true,
  };
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(config.workspace, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

async function run() {
  if (!fs.existsSync(RENDERER_PATH) || !fs.existsSync(PRELOAD_PATH)) {
    throw new Error('run npm run build first');
  }

  hadAmbientKey = Object.prototype.hasOwnProperty.call(process.env, 'MAKO_API_KEY');
  ambientKey = process.env.MAKO_API_KEY;
  delete process.env.MAKO_API_KEY;

  const server = await startFakeModel(() => textReply('证据链路已接通：这是本地 fake model 的回复。'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-onboarding-evidence-'));
  const configPath = path.join(root, 'mako.config.json');
  const authPath = path.join(root, 'auth.json');
  writeConfig(configPath, root, server.baseUrl);

  const library = resolveCoreLibrary();
  const worker = resolveWorker();
  record(`electron ${process.versions.electron}`);
  record(`core library ${library.path}`);
  record(`worker ${worker.path}`);
  record('fake key + local fake endpoint only; not a real provider');
  if (!library.path || !worker.path) {
    throw new Error('core library or worker not found');
  }

  controller = new RuntimeController({
    userDataDir: root,
    configPath,
    credentials: createCredentials({ authPath }),
    loadConfig,
    createBinding,
    SessionManager,
    SessionRegistry,
    resolveCoreLibrary: () => library,
    resolveWorker: () => worker,
    workerDiagnostic,
    emit: post,
    runtimeSearch: () => ({ resourcesPath: null }),
  });
  registerIpc();

  try {
    await loadRenderer();
    record('--- 1. boot without credential ---');
    controller.boot();
    await until('Boolean(document.querySelector(\'[data-runtime-state="needs-credential"]\'))');
    await until('document.querySelector("#input").disabled === true');
    await capture('evidence-onboarding-01-needs-credential.png');
    record(`runtime state: ${await js('document.querySelector("[data-runtime-state]").dataset.runtimeState')}`);

    record('--- 2. open model access panel ---');
    await js('document.querySelector(\'[data-model-action="configure"]\').click(); true');
    await until('Boolean(document.querySelector("[data-model-panel]"))');
    await capture('evidence-onboarding-02-panel.png');

    record('--- 3. fill, test connection ---');
    await fill('[data-model-field="baseUrl"]', server.baseUrl);
    await fill('[data-model-field="model"]', 'fake-model');
    await fill('[data-model-field="key"]', FAKE_API_KEY);
    await until('!document.querySelector("[data-model-test]").disabled');
    await js('document.querySelector("[data-model-test]").click(); true');
    await until('Boolean(document.querySelector(\'[data-model-test-result="ok"]\'))');
    record(`test result: ${await js('document.querySelector("[data-model-test-result]").innerText')}`);
    await capture('evidence-onboarding-03-test-ok.png');

    record('--- 4. save config and auth ---');
    await js('document.querySelector("[data-model-save]").click(); true');
    await until('Boolean(document.querySelector("[data-model-save-result]"))');
    record(`save result: ${await js('document.querySelector("[data-model-save-result]").innerText')}`);
    assertSave(await js('document.querySelector("[data-model-save-result]").dataset.modelSaveResult'));
    await js('document.querySelector(".model-access-actions [data-model-cancel]").click(); true');
    await until('!document.querySelector("[data-model-panel]")');

    record('--- 5. retry builds runtime ---');
    await js('document.querySelector(\'[data-runtime-state] [data-model-action="retry"]\').click(); true');
    await until('!document.querySelector("[data-runtime-state]")');
    await until('!document.querySelector("#input").disabled');
    record(`runtime state: ${await js('window.mako.getState().then((s) => s.runtimeState)')}`);

    record('--- 6. submit one real core turn ---');
    await fill('#input', 'say hello from the evidence run');
    await until('!document.querySelector("#action-button").disabled');
    await js('document.querySelector("#action-button").click(); true');
    await until('Boolean(document.querySelector(".event-done"))', 20000);
    await until('!document.querySelector("#input").disabled');
    await capture('evidence-onboarding-04-done.png');

    const dom = await js(`(() => ({
      done: document.querySelector(".event-done")?.textContent || "",
      user: [...document.querySelectorAll(".event-user")].map((n) => n.innerText),
      rows: [...document.querySelectorAll(".event-assistant, .event-done")].map((n) => n.innerText),
    }))()`);
    record(`renderer assertions: ${JSON.stringify(dom)}`);

    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const turnRequests = server.requests.filter((request) =>
      JSON.stringify(request.body.messages || '').includes('say hello from the evidence run'),
    );
    const checks = {
      doneVisible:
        dom.done.includes('完成') &&
        dom.rows.some((line) => line.includes('证据链路已接通')),
      userVisible: dom.user.some((line) => line.includes('say hello from the evidence run')),
      modelRequested: turnRequests.length === 1,
      requestHasGoal: turnRequests.length === 1,
      configBaseUrl: config.base_url === server.baseUrl,
      configHasNoKey: !JSON.stringify(config).includes(FAKE_API_KEY),
      authSaved: auth.api_key === FAKE_API_KEY,
      authMode: (fs.statSync(authPath).mode & 0o777) === 0o600,
      envIsolated: !Object.prototype.hasOwnProperty.call(process.env, 'MAKO_API_KEY'),
      keyNotInLog: !log.join('\n').includes(FAKE_API_KEY),
    };
    record(`checks: ${JSON.stringify(checks)}`);
    const failed = Object.entries(checks)
      .filter(([, ok]) => !ok)
      .map(([name]) => name);
    if (failed.length > 0) {
      throw new Error(`checks failed: ${failed.join(', ')}`);
    }
  } finally {
    if (controller) {
      await controller.shutdown({ timeoutMs: 2000 }).catch(() => {});
    }
    await server.close();
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    fs.rmSync(root, { recursive: true, force: true });
    if (hadAmbientKey) {
      process.env.MAKO_API_KEY = ambientKey;
    } else {
      delete process.env.MAKO_API_KEY;
    }
  }
}

function assertSave(value) {
  if (value !== 'saved') {
    throw new Error(`expected savedKey=true, renderer reported ${value}`);
  }
}

function writeLog() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(EVIDENCE_DIR, 'evidence-onboarding-run.log'),
    `${log.join('\n')}\n`,
    'utf8',
  );
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  app.dock?.hide();
  try {
    await run();
    if (!ambientKeyRestored()) {
      throw new Error('ambient MAKO_API_KEY was not restored');
    }
    record('ambient MAKO_API_KEY restored');
    record('ONBOARDING CLOSED LOOP OK');
    writeLog();
    app.exit(0);
  } catch (err) {
    record(`FAILED: ${err.stack || err.message}`);
    writeLog();
    app.exit(1);
  }
});
