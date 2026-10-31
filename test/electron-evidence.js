'use strict';

// 实机证据：在真实 Electron 主进程 runtime 里，用真实 libmako_core.dylib + 本地 fake
// SSE server，复用 src/session.js 跑一个完整最小闭环，把 session 发出的事件流打成日志。
// 这是"壳驱动引擎跑一轮 agent、收事件流、过审批"的可复现证据。
// 运行：electron test/electron-evidence.js（见 package.json 的 evidence 脚本）。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { createBinding, CODES } = require('../src/binding');
const { Session } = require('../src/session');
const { startFakeModel, textReply, toolReply } = require('./fake-model-server');

const WORKER_PATH = path.resolve(
  __dirname,
  '../../mako-core/target/release',
  process.platform === 'win32' ? 'mako-worker.exe' : 'mako-worker',
);

const log = [];
function record(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  log.push(stamped);
  console.log(stamped);
}

async function runClosedLoop() {
  record(`electron ${process.versions.electron}  node ${process.versions.node}`);
  record(`dylib ${createBinding().libraryPath}`);
  record(`worker ${WORKER_PATH} exists=${fs.existsSync(WORKER_PATH)}`);

  // fake SSE server：第一轮回工具调用（写文件），第二轮回文本。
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
    // 这三个回调就是真实 main/index.js 转发给 renderer 的那三路。
    onEvent: (envelope) => {
      const e = envelope.event;
      let extra = '';
      if (e.type === 'text_delta') extra = ` "${e.delta ?? e.text ?? ''}"`;
      else if (e.type === 'text') extra = ` "${(e.text ?? '').slice(0, 60)}"`;
      else if (e.type === 'action_request') extra = ` ${e.tool} ${JSON.stringify(e.args)}`;
      else if (e.type === 'need_confirm') extra = ` call_id=${e.call_id}`;
      else if (e.type === 'action_result') extra = ` is_error=${e.is_error} "${e.summary}"`;
      else if (e.type === 'done') extra = ` answer="${(e.answer ?? '').slice(0, 60)}"`;
      else if (e.type === 'error') extra = ` "${e.message}"`;
      record(`  event: ${e.type}${extra}`);

      // 审批留壳：收到 need_confirm 弹"用户批准"（这里自动批准，模拟用户点批准）。
      if (e.type === 'need_confirm') {
        record(`  >>> user approves ${e.call_id}`);
        setTimeout(() => session.decide(e.call_id, 'approve'), 0);
      }
    },
    onState: (s) => record(`  state: phase=${s.phase} status=${s.status}`),
    onNotice: (m) => record(`  notice: ${m}`),
  });

  record('open session');
  session.open();

  record('--- turn 1: submit "write an evidence file" ---');
  await session.startTurn('write an evidence file');
  record(`turn 1 final status = ${session.snapshot().status} (DONE=${CODES.STATUS_DONE})`);

  const target = path.join(workspace, 'evidence.txt');
  record(`evidence.txt exists on disk = ${fs.existsSync(target)}`);
  if (fs.existsSync(target)) {
    record(`evidence.txt content = "${fs.readFileSync(target, 'utf8')}"`);
  }

  record('--- turn 2: continue "thanks" ---');
  await session.startTurn('thanks');
  record(`turn 2 final status = ${session.snapshot().status}`);

  // 导出/加载往返证据。
  const envelope = session.binding.export(session.engine);
  record(`exported TaskMemo envelope: ${envelope.length} bytes`);

  session.dispose();
  await server.close();
  fs.rmSync(root, { recursive: true, force: true });

  const logPath = path.join(__dirname, '..', 'docs', '交换区-不提交', 'evidence-run.log');
  fs.writeFileSync(logPath, log.join('\n') + '\n', 'utf8');
  record(`evidence log written to ${logPath}`);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  try {
    await runClosedLoop();
    record('CLOSED LOOP OK');
    app.exit(0);
  } catch (err) {
    record(`FAILED: ${err.stack || err.message}`);
    app.exit(1);
  }
});
