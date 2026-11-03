'use strict';

// 实机证据：在真实 Electron runtime 里加载生产 renderer，经真实 preload/IPC
// 驱动真实 libmako_core.dylib + 本地 fake SSE server，走完
// submit → action_request → need_confirm → approve → action_result → text_delta → done。
// 运行：electron test/electron-evidence.js（见 package.json 的 evidence 脚本）。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { createBinding, CODES } = require('../src/binding');
const { Session } = require('../src/session');
const { startFakeModel, textReply, toolReply } = require('./fake-model-server');

const WORKER_PATH = path.resolve(
  __dirname,
  '../../mako-core/target/release',
  process.platform === 'win32' ? 'mako-worker.exe' : 'mako-worker',
);
const RENDERER_PATH = path.join(__dirname, '..', 'out', 'renderer', 'index.html');
const PRELOAD_PATH = path.join(__dirname, '..', 'out', 'preload', 'index.js');
const EVIDENCE_DIR = path.join(__dirname, '..', 'docs', '交换区-不提交');
const FAKE_API_KEY = 'evidence-local-fake-key';

const log = [];
const observedEventTypes = new Set();
let evidenceWindow = null;
let rendererReady = false;

function record(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  log.push(stamped);
  console.log(stamped);
}

function sendToRenderer(message) {
  if (!rendererReady || !evidenceWindow || evidenceWindow.isDestroyed()) {
    return;
  }
  if (message.type === 'state') {
    message = {
      runtimeState: 'ready',
      runtimeStale: false,
      startupIssue: null,
      ...message,
    };
  }
  evidenceWindow.webContents.send('mako:message', message);
}

function writeEvidenceLog() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const logPath = path.join(EVIDENCE_DIR, 'evidence-run.log');
  fs.writeFileSync(logPath, log.join('\n') + '\n', 'utf8');
  return logPath;
}

function loadRenderer() {
  return new Promise((resolve, reject) => {
    evidenceWindow = new BrowserWindow({
      width: 1040,
      height: 760,
      minWidth: 720,
      minHeight: 520,
      show: false,
      focusable: false,
      skipTaskbar: true,
      paintWhenInitiallyHidden: true,
      backgroundColor: '#ededed',
      title: 'mako evidence',
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 16 } : undefined,
      webPreferences: {
        preload: PRELOAD_PATH,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    evidenceWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    evidenceWindow.webContents.on('did-finish-load', () => {
      rendererReady = true;
      resolve();
    });
    evidenceWindow.webContents.on('did-fail-load', (_event, code, description) => {
      reject(new Error(`renderer failed to load: ${code} ${description}`));
    });
    evidenceWindow.on('closed', () => {
      rendererReady = false;
      evidenceWindow = null;
    });
    evidenceWindow.loadFile(RENDERER_PATH);
  });
}

function registerIpc(session) {
  const sessionView = () => ({
    id: 'evidence',
    name: 'Evidence',
    createdAt: null,
    approvalMode: 'on-request',
    active: true,
    ...session.snapshot(),
  });

  ipcMain.on('mako:window-theme', (_event, theme) => {
    if (!evidenceWindow || evidenceWindow.isDestroyed()) {
      return;
    }
    evidenceWindow.setBackgroundColor(theme === 'light' ? '#ededed' : '#0e0e0e');
  });

  ipcMain.handle('mako:submit', (_event, text) => {
    try {
      session.startTurn(text).catch((err) => sendToRenderer({ type: 'notice', message: err.message }));
      return { ok: true };
    } catch (err) {
      sendToRenderer({ type: 'notice', message: err.message });
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:decide', (_event, callId, decision) => {
    try {
      session.decide(callId, decision);
      return { ok: true };
    } catch (err) {
      sendToRenderer({ type: 'notice', message: err.message });
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:cancel', () => {
    try {
      session.cancel();
      return { ok: true };
    } catch (err) {
      sendToRenderer({ type: 'notice', message: err.message });
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:resume', () => {
    try {
      session.resume().catch((err) => sendToRenderer({ type: 'notice', message: err.message }));
      return { ok: true };
    } catch (err) {
      sendToRenderer({ type: 'notice', message: err.message });
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('mako:state', () => ({
    ...session.snapshot(),
    runtimeState: 'ready',
    runtimeStale: false,
    startupIssue: null,
  }));
  ipcMain.handle('mako:capabilities-get', () => ({
    imageSupport: false,
    mcpServers: [],
    skill: null,
  }));
  ipcMain.handle('mako:capabilities-set', () => ({
    ok: false,
    message: 'evidence: read-only',
  }));
  ipcMain.handle('mako:sessions-list', () => ({
    activeId: 'evidence',
    sessions: [sessionView()],
    pendingReconfigure: false,
  }));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function executeInRenderer(expression) {
  return evidenceWindow.webContents.executeJavaScript(expression, true);
}

async function waitForRenderer(expression, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await executeInRenderer(expression)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for renderer: ${expression}`);
    }
    await delay(20);
  }
}

async function capture(name) {
  await delay(120);
  const image = await evidenceWindow.webContents.capturePage();
  const target = path.join(EVIDENCE_DIR, name);
  fs.writeFileSync(target, image.toPNG());
  record(`screenshot ${target}`);
  return target;
}

async function submitFromRenderer(text) {
  await executeInRenderer(`(() => {
    const input = document.querySelector('#input');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await waitForRenderer('!document.querySelector("#action-button").disabled');
  await executeInRenderer('document.querySelector("#action-button").click(); true');
}

async function runClosedLoop() {
  record(`electron ${process.versions.electron}  node ${process.versions.node}`);
  record(`dylib ${createBinding().libraryPath}`);
  record(`worker ${WORKER_PATH} exists=${fs.existsSync(WORKER_PATH)}`);
  record(`renderer ${RENDERER_PATH} exists=${fs.existsSync(RENDERER_PATH)}`);
  record(`preload ${PRELOAD_PATH} exists=${fs.existsSync(PRELOAD_PATH)}`);
  if (!fs.existsSync(RENDERER_PATH) || !fs.existsSync(PRELOAD_PATH)) {
    throw new Error('run npm run build before npm run evidence');
  }

  // fake endpoint 不校验 key；固定用占位值，绝不借用环境里的真实 key。
  const ambientApiKey = process.env.MAKO_API_KEY;
  process.env.MAKO_API_KEY = FAKE_API_KEY;

  const server = await startFakeModel(({ index }) => {
    if (index === 0) {
      return toolReply('call-evidence', 'write_file', {
        path: 'evidence.txt',
        content: 'hello from mako desktop',
      });
    }
    return textReply('Done. I wrote evidence.txt for you.');
  });
  record(`fake model server at ${server.baseUrl}`);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-evidence-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  let session;
  session = new Session({
    binding: createBinding(),
    config: {
      taskdir: path.join(root, 'task'),
      workspace_root: workspace,
      base_url: server.baseUrl,
      model: 'fake',
      model_timeout_ms: 5000,
      decision_timeout_ms: 5000,
      worker_path: WORKER_PATH,
    },
    pollIntervalMs: 10,
    // 这三路就是真实 main/index.js 转发给 renderer 的回调。
    onEvent: (envelope) => {
      const event = envelope.event;
      observedEventTypes.add(event.type);
      let extra = '';
      if (event.type === 'text_delta') extra = ` "${event.delta ?? event.text ?? ''}"`;
      else if (event.type === 'text') extra = ` "${(event.text ?? '').slice(0, 80)}"`;
      else if (event.type === 'action_request') {
        extra = ` ${event.tool} ${JSON.stringify(event.args)}`;
      } else if (event.type === 'need_confirm') extra = ` call_id=${event.call_id}`;
      else if (event.type === 'action_result') {
        extra = ` is_error=${event.is_error} "${event.summary}"`;
      } else if (event.type === 'done') extra = ` answer="${(event.answer ?? '').slice(0, 80)}"`;
      else if (event.type === 'error') extra = ` "${event.message}"`;
      record(`  event: ${event.type}${extra}`);
      sendToRenderer({ type: 'event', envelope });
    },
    onState: (state) => {
      record(`  state: phase=${state.phase} status=${state.status}`);
      sendToRenderer({ type: 'state', ...state });
    },
    onNotice: (message) => {
      record(`  notice: ${message}`);
      sendToRenderer({ type: 'notice', message });
    },
  });

  try {
    registerIpc(session);
    record('load production renderer');
    await loadRenderer();
    await waitForRenderer('Boolean(window.mako) && Boolean(document.querySelector("#input"))');

    record('open session');
    session.open();
    await waitForRenderer('!document.querySelector("#input").disabled');

    record('--- submit from renderer: "write an evidence file" ---');
    await submitFromRenderer('write an evidence file');

    await waitForRenderer(
      'document.querySelectorAll(".event-confirm").length === 1 && Boolean(document.querySelector(\'[data-confirm="approve"]:not([disabled])\'))',
    );
    const confirmText = await executeInRenderer(
      'document.querySelector(".event-confirm").innerText',
    );
    record(`confirm card visible: ${JSON.stringify(confirmText)}`);
    await capture('evidence-01-confirm.png');

    record('click approve in renderer');
    await executeInRenderer('document.querySelector(\'[data-confirm="approve"]\').click(); true');
    await waitForRenderer(
      'Boolean(document.querySelector(".event-done")) && document.body.innerText.includes("Done. I wrote evidence.txt for you.")',
    );

    const assertions = await executeInRenderer(`(() => ({
      confirmCards: document.querySelectorAll('.event-confirm').length,
      actionCards: document.querySelectorAll('.event-action').length,
      streamingCards: document.querySelectorAll('.event.streaming').length,
      loadingVisible: Boolean(document.querySelector('.event.loading')),
      resultText: document.querySelector('.event-result')?.innerText || '',
      assistantText: [...document.querySelectorAll('.event-assistant')].map((node) => node.innerText).join('\\n'),
      doneText: document.querySelector('.event-done')?.innerText || '',
    }))()`);
    record(`renderer assertions: ${JSON.stringify(assertions)}`);
    if (assertions.confirmCards !== 1 || assertions.actionCards !== 0) {
      throw new Error('confirm card was not merged into exactly one card');
    }
    if (assertions.streamingCards !== 0 || assertions.loadingVisible) {
      throw new Error('transient streaming or loading UI remained after completion');
    }
    if (!assertions.resultText.includes('wrote evidence.txt')) {
      throw new Error('tool result was not rendered');
    }
    if (!assertions.assistantText.includes('Done. I wrote evidence.txt for you.')) {
      throw new Error('final assistant text was not rendered');
    }
    for (const type of ['need_confirm', 'action_result', 'text_delta', 'text', 'done']) {
      if (!observedEventTypes.has(type)) {
        throw new Error(`event stream did not include ${type}`);
      }
    }
    const evidenceLog = log.join('\n');
    if (
      evidenceLog.includes(FAKE_API_KEY) ||
      (ambientApiKey && evidenceLog.includes(ambientApiKey))
    ) {
      throw new Error('API key leaked into evidence log');
    }
    await capture('evidence-02-done.png');

    const target = path.join(workspace, 'evidence.txt');
    record(`evidence.txt exists on disk = ${fs.existsSync(target)}`);
    if (!fs.existsSync(target)) {
      throw new Error('approved write_file did not produce evidence.txt');
    }
    record(`evidence.txt content = "${fs.readFileSync(target, 'utf8')}"`);
    record(`turn final status = ${session.snapshot().status} (DONE=${CODES.STATUS_DONE})`);

    const envelope = session.binding.export(session.engine);
    record(`exported TaskMemo envelope: ${envelope.length} bytes`);
  } finally {
    session.dispose();
    await server.close();
    if (evidenceWindow && !evidenceWindow.isDestroyed()) {
      evidenceWindow.destroy();
    }
    fs.rmSync(root, { recursive: true, force: true });
    record(`evidence log written to ${writeEvidenceLog()}`);
  }
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  app.dock?.hide();
  try {
    await runClosedLoop();
    record('CLOSED LOOP OK');
    app.exit(0);
  } catch (err) {
    record(`FAILED: ${err.stack || err.message}`);
    writeEvidenceLog();
    app.exit(1);
  }
});
