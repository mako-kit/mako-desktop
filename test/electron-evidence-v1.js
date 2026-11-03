'use strict';

// V1 实机证据：真实 Electron + 生产 renderer/preload + 真实 libmako_core + worker + 本地 fake SSE server。
// 链路：新建会话 → 带图提交 → 运行中 steer → 排队两条并取消一条 → 审批 → 结果卡 → done → 队列续跑 → done。
// 运行：npm run build && electron test/electron-evidence-v1.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
const { createBinding } = require('../src/binding');
const { ImageTokens } = require('../src/images');
const { resolveCoreLibrary, resolveWorker } = require('../src/runtime-paths');
const { SessionManager } = require('../src/session-manager');
const { SessionRegistry } = require('../src/session-registry');
const { startFakeModel, textReply, toolReply } = require('./fake-model-server');

const RENDERER_PATH = path.join(__dirname, '..', 'out', 'renderer', 'index.html');
const PRELOAD_PATH = path.join(__dirname, '..', 'out', 'preload', 'index.js');
const EVIDENCE_DIR = path.join(__dirname, '..', 'docs', '交换区-不提交');
const FAKE_API_KEY = 'evidence-local-fake-key';
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const log = [];
let win = null;
let rendererReady = false;
const pending = [];

function record(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  log.push(stamped);
  console.log(stamped);
}

function post(message) {
  if (message.type === 'state') {
    // V1 证据直接驱动 SessionManager；补齐 React shell 从 RuntimeController 获得的启动字段。
    message = {
      runtimeState: 'ready',
      runtimeStale: false,
      startupIssue: null,
      ...message,
    };
  }
  if (message.type === 'event') {
    const event = message.envelope.event;
    let extra = '';
    if (event.type === 'action_result') extra = ` is_error=${event.is_error} "${event.summary}"`;
    else if (event.type === 'need_confirm' || event.type === 'action_request') extra = ` ${event.tool}`;
    else if (event.type === 'done') extra = ` "${event.answer}"`;
    if (event.type !== 'text_delta') record(`  event: ${event.type}${extra}`);
  } else if (message.type !== 'sessions') {
    record(`  push: ${message.type} ${JSON.stringify({ ...message, type: undefined }).slice(0, 160)}`);
  }
  if (rendererReady && win && !win.isDestroyed()) win.webContents.send('mako:message', message);
  else pending.push(message);
}

function handle(channel, action) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const result = await action(...args);
      return result && typeof result === 'object' && 'ok' in result ? result : { ok: true, ...result };
    } catch (err) {
      post({ type: 'notice', message: err.message });
      return { ok: false, message: err.message };
    }
  });
}

// 与 src/main/index.js 同形的 IPC（证据脚本不依赖 app 单例/userData 生命周期）。
function registerIpc({ manager, tokens, imagePath, capabilities }) {
  ipcMain.on('mako:window-theme', () => {});
  handle('mako:submit', (text, imageTokens) => {
    const images = tokens.take(imageTokens);
    manager.current().startTurn(text, images).catch((err) => post({ type: 'notice', message: err.message }));
    return { ok: true };
  });
  handle('mako:decide', (callId, decision) => {
    manager.current().decide(callId, decision);
    return { ok: true };
  });
  handle('mako:cancel', () => {
    manager.current().cancel();
    return { ok: true };
  });
  handle('mako:resume', () => ({ ok: true }));
  ipcMain.handle('mako:state', () => ({
    ...manager.current().snapshot(),
    runtimeState: 'ready',
    runtimeStale: false,
    startupIssue: null,
  }));
  handle('mako:steer', (text) => {
    const result = manager.current().steer(text);
    post({ type: 'steer', text: text.trim(), ...result });
    return { ok: result.outcome !== 'rejected', ...result };
  });
  handle('mako:enqueue', (text) => manager.current().enqueue(text));
  handle('mako:cancel-queued', (id) => manager.current().cancelQueued(id));
  // 原生选图框无法自动驱动：证据里直接登记一张临时 PNG，走同一套 token 机制。
  handle('mako:pick-images', () => {
    const { token, mime } = tokens.register(imagePath);
    const thumbnail = nativeImage.createFromPath(imagePath).resize({ width: 160 }).toDataURL();
    return { images: [{ token, mime, size: fs.statSync(imagePath).size, name: 'pixel.png', thumbnail }] };
  });
  handle('mako:discard-image', (token) => {
    tokens.discard(token);
    return { ok: true };
  });
  handle('mako:capabilities-get', () => capabilities);
  handle('mako:capabilities-set', () => ({ ok: false, message: 'evidence: read-only' }));
  handle('mako:sessions-list', () => manager.list());
  handle('mako:sessions-create', (name) => manager.create(name));
  handle('mako:sessions-activate', (id) => manager.activate(id));
  handle('mako:sessions-approval', (id, mode) => manager.setApprovalMode(id, mode));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const js = (expression) => win.webContents.executeJavaScript(expression, true);

async function until(expression, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await js(expression)) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for renderer: ${expression}`);
    await delay(20);
  }
}

async function capture(name) {
  await delay(150);
  const target = path.join(EVIDENCE_DIR, name);
  fs.writeFileSync(target, (await win.webContents.capturePage()).toPNG());
  record(`screenshot ${target}`);
}

async function typeDraft(text) {
  await js(`(() => {
    const input = document.querySelector('#input');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(text)});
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
      title: 'mako v1 evidence',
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
      for (const message of pending.splice(0)) win.webContents.send('mako:message', message);
      resolve();
    });
    win.webContents.on('did-fail-load', (_e, code, desc) => reject(new Error(`renderer failed: ${code} ${desc}`)));
    win.loadFile(RENDERER_PATH);
  });
}

async function run() {
  if (!fs.existsSync(RENDERER_PATH) || !fs.existsSync(PRELOAD_PATH)) {
    throw new Error('run npm run build first');
  }
  const ambientKey = process.env.MAKO_API_KEY;
  process.env.MAKO_API_KEY = FAKE_API_KEY;
  const library = resolveCoreLibrary();
  const worker = resolveWorker();
  record(`electron ${process.versions.electron}`);
  record(`core library ${library.path}`);
  record(`worker ${worker.path}`);
  if (!library.path || !worker.path) throw new Error('core library or worker not found');

  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const server = await startFakeModel(async ({ index, body }) => {
    record(`model request #${index} (${JSON.stringify(body.messages).length} bytes of messages)`);
    if (index === 0) {
      await hold;
      return toolReply('call-v1', 'write_file', { path: 'v1.txt', content: 'from v1 evidence' });
    }
    if (index === 1) return textReply('Wrote v1.txt and noted your focus on tests.');
    return textReply('Queued follow-up handled.');
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-v1-evidence-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const imagePath = path.join(root, 'pixel.png');
  fs.writeFileSync(imagePath, ONE_PIXEL_PNG);

  const loaded = {
    config: {
      taskdir: path.join(root, 'legacy-task'),
      workspace,
      base_url: server.baseUrl,
      model: 'fake',
      image_support: true,
      approval_mode: '',
      mcp_servers: [],
      skill_dir: '',
      skill_enabled: true,
    },
  };
  const manager = new SessionManager({
    binding: createBinding({ libraryPath: library.path }),
    loaded,
    registry: new SessionRegistry({ userDataDir: path.join(root, 'userData'), defaultTaskdir: loaded.config.taskdir }),
    workerPath: worker.path,
    post,
    pollIntervalMs: 10,
  });
  const tokens = new ImageTokens();
  registerIpc({ manager, tokens, imagePath, capabilities: { imageSupport: true, mcpServers: [], skill: null } });

  try {
    await loadRenderer();
    manager.boot();
    await until('Boolean(document.querySelector("#input")) && !document.querySelector("#input").disabled');

    record('--- 1. new session ---');
    await js('document.querySelector("#sessions-button").click(); true');
    await until('!document.querySelector("#sessions-panel").hidden');
    await js('document.querySelector("#session-create").click(); true');
    await until('document.querySelectorAll(".session-row").length === 2 && document.body.innerText.includes("历史暂不可显示")');
    await until('!document.querySelector("#input").disabled');
    record(`sessions: ${await js('[...document.querySelectorAll(".session-row")].map(n => n.innerText.replace(/\\n/g, " ")).join(" | ")')}`);

    record('--- 2. submit with an image ---');
    await until('!document.querySelector("#attach-button").disabled');
    await js('document.querySelector("#attach-button").click(); true');
    await until('document.querySelectorAll("#attachment-tray img").length === 1');
    await typeDraft('write a file for this image');
    await until('!document.querySelector("#action-button").disabled');
    await js('document.querySelector("#action-button").click(); true');
    await until('document.querySelectorAll(".event-user .event-images img").length === 1');
    await until('Boolean(document.querySelector("#steer-button"))');

    record('--- 3. steer while running ---');
    await typeDraft('please focus on tests');
    await until('!document.querySelector("#steer-button").disabled');
    await js('document.querySelector("#steer-button").click(); true');
    await until('document.body.innerText.includes("已插入当前回合")');

    record('--- 4. enqueue two, cancel the second ---');
    for (const text of ['queued follow-up', 'queued to cancel']) {
      await typeDraft(text);
      await until('!document.querySelector("#enqueue-button").disabled');
      await js('document.querySelector("#enqueue-button").click(); true');
    }
    await until('document.querySelectorAll(".queue-item").length === 2');
    await capture('evidence-v1-01-running.png');
    await js('document.querySelectorAll("[data-queue-cancel]")[1].click(); true');
    await until('document.querySelectorAll(".queue-item").length === 1');

    record('--- 5. release model → approve ---');
    release();
    await until('Boolean(document.querySelector(\'.event-confirm [data-confirm="approve"]:not([disabled])\'))');
    await capture('evidence-v1-02-confirm.png');
    await js('document.querySelector(\'[data-confirm="approve"]\').click(); true');

    record('--- 6. result → done → queued follow-up → done ---');
    await until('document.querySelectorAll(".event-done").length === 2', 15000);
    await until('!document.querySelector("#input").disabled');
    await capture('evidence-v1-03-done.png');

    const dom = await js(`(() => ({
      userBubbles: [...document.querySelectorAll('.event-user')].map((n) => n.innerText.replace(/\\n/g, ' ')),
      decision: document.querySelector('.confirm-decision')?.innerText || '',
      results: [...document.querySelectorAll('.event-result')].map((n) => n.dataset.result + ':' + n.innerText.replace(/\\n/g, ' ')),
      done: document.querySelectorAll('.event-done').length,
      queueItems: document.querySelectorAll('.queue-item').length,
    }))()`);
    record(`renderer assertions: ${JSON.stringify(dom)}`);

    const requestBodies = server.requests.map((r) => JSON.stringify(r.body.messages));
    const checks = {
      imageInFirstRequest: requestBodies[0].includes('data:image/png;base64,'),
      steerInSecondRequest: Boolean(requestBodies[1] && requestBodies[1].includes('please focus on tests')),
      queuedRunExecuted: Boolean(requestBodies[2] && requestBodies[2].includes('queued follow-up')),
      cancelledNeverSent: !requestBodies.some((body) => body.includes('queued to cancel')),
      fileWritten: fs.existsSync(path.join(workspace, 'v1.txt')),
      approved: dom.decision.includes('已批准'),
      okResultCard: dom.results.some((line) => line.startsWith('ok:') && line.toLowerCase().includes('write_file')),
      queueBubbleTagged: dom.userBubbles.some((line) => line.includes('来自队列') && line.includes('queued follow-up')),
      twoDone: dom.done === 2,
      queueEmpty: dom.queueItems === 0,
    };
    record(`checks: ${JSON.stringify(checks)}`);
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    if (failed.length > 0) throw new Error(`checks failed: ${failed.join(', ')}`);
    const text = log.join('\n');
    if (text.includes(FAKE_API_KEY) || (ambientKey && text.includes(ambientKey))) {
      throw new Error('API key leaked into evidence log');
    }
  } finally {
    manager.closeSession();
    await server.close();
    if (win && !win.isDestroyed()) win.destroy();
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'evidence-v1-run.log'), `${log.join('\n')}\n`, 'utf8');
  }
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  app.dock?.hide();
  try {
    await run();
    record('V1 CLOSED LOOP OK');
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'evidence-v1-run.log'), `${log.join('\n')}\n`, 'utf8');
    app.exit(0);
  } catch (err) {
    record(`FAILED: ${err.stack || err.message}`);
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'evidence-v1-run.log'), `${log.join('\n')}\n`, 'utf8');
    app.exit(1);
  }
});
