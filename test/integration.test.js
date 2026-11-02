'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBinding, CODES } = require('../src/binding');
const { Session } = require('../src/session');
const { startFakeModel, textReply, toolReply, waitFor } = require('./fake-model-server');

process.env.MAKO_API_KEY = 'integration-test-key';

// v4 安全围栏要求工具在沙箱 worker 子进程里执行；core 需要知道 mako-worker 在哪。
// 测试里显式指向已构建的 worker，与真实壳的 resolveWorkerPath 同源。
const WORKER_PATH = path.resolve(
  __dirname,
  '../../mako-core/target/release',
  process.platform === 'win32' ? 'mako-worker.exe' : 'mako-worker',
);

function makeWorkspace(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return { root, workspace, taskdir: path.join(root, 'task') };
}

function makeSession({ server, taskdir, workspace, onEvent = () => {} }) {
  const session = new Session({
    binding: createBinding(),
    config: {
      taskdir,
      workspace_root: workspace,
      base_url: server.baseUrl,
      model: 'fake',
      model_timeout_ms: 5000,
      decision_timeout_ms: 5000,
      worker_path: WORKER_PATH,
    },
    pollIntervalMs: 5,
    onEvent,
  });
  session.open();
  return session;
}

test('two turns continue through core with the prior assistant text in context', async () => {
  const server = await startFakeModel(({ index }) =>
    textReply(index === 0 ? 'reply one' : 'reply two'),
  );
  const paths = makeWorkspace('mako-two-turn-');
  const events = [];
  const session = makeSession({ ...paths, server, onEvent: (event) => events.push(event) });

  try {
    await session.startTurn('first');
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);
    await session.startTurn('second');
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);

    assert.equal(server.requests.length, 2);
    const secondMessages = JSON.stringify(server.requests[1].body.messages);
    assert.match(secondMessages, /first/);
    assert.match(secondMessages, /reply one/);
    assert.match(secondMessages, /second/);
    assert.equal(events.at(-1).event.type, 'done');
    assert.equal(events.at(-1).event.answer, 'reply two');
  } finally {
    session.dispose();
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

async function runConfirmCase(decision) {
  const server = await startFakeModel(({ index }) => {
    if (index === 0) {
      return toolReply('call-write', 'write_file', {
        path: 'confirmed.txt',
        content: 'written',
      });
    }
    return textReply('finished');
  });
  const paths = makeWorkspace(`mako-confirm-${decision}-`);
  const events = [];
  let session;
  session = makeSession({
    ...paths,
    server,
    onEvent: (event) => {
      events.push(event);
      if (event.event.type === 'need_confirm') {
        setTimeout(() => session.decide(event.event.call_id, decision), 0);
      }
    },
  });

  try {
    await session.startTurn('write a file');
    const types = events.map((event) => event.event.type);
    assert.ok(types.includes('need_confirm'));
    assert.ok(types.includes('action_result'));

    const result = events.find((event) => event.event.type === 'action_result').event;
    const target = path.join(paths.workspace, 'confirmed.txt');
    if (decision === 'approve') {
      assert.equal(result.is_error, false);
      assert.equal(fs.readFileSync(target, 'utf8'), 'written');
    } else {
      assert.equal(result.is_error, true);
      assert.equal(result.summary, 'user rejected');
      assert.equal(fs.existsSync(target), false);
    }
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);
  } finally {
    session.dispose();
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
}

test('need_confirm approval executes the tool and rejection does not', async () => {
  await runConfirmCase('approve');
  await runConfirmCase('reject');
});

test('cancel drains to the cancelled terminal event and permits the next turn', async () => {
  const server = await startFakeModel(async ({ index }) => {
    if (index === 0) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return textReply('late reply');
    }
    return textReply('after cancel');
  });
  const paths = makeWorkspace('mako-cancel-');
  const events = [];
  const session = makeSession({ ...paths, server, onEvent: (event) => events.push(event) });

  try {
    const turn = session.startTurn('slow turn');
    await waitFor(() => server.requests.length === 1);
    session.cancel();
    await turn;

    const error = events.find((event) => event.event.type === 'error');
    assert.equal(error.event.message, 'run cancelled');
    assert.equal(events.some((event) => event.event.type === 'done'), false);
    assert.equal(session.snapshot().status, CODES.STATUS_CANCELLED);

    await session.startTurn('next turn');
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);
    assert.equal(events.at(-1).event.answer, 'after cancel');
  } finally {
    session.dispose();
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('a successful turn exports a TaskMemo that loads into an empty taskdir and continues', async () => {
  const server = await startFakeModel(({ index }) =>
    textReply(index === 0 ? 'first answer' : 'second answer'),
  );
  const paths = makeWorkspace('mako-export-load-');
  const sourceEvents = [];
  const source = makeSession({ ...paths, server, onEvent: (e) => sourceEvents.push(e) });

  const binding = createBinding();
  let loaded = null;
  try {
    // 源 taskdir 跑一轮，得到可导出的 TaskMemo。
    await source.startTurn('first');
    assert.equal(source.snapshot().status, CODES.STATUS_DONE);

    // 直接经 binding 导出 envelope（两步缓冲 + MAKO_EXPORT_ALL）。
    const envelope = source.binding.export(source.engine);
    assert.ok(envelope.length > 0);
    const parsed = JSON.parse(envelope);
    assert.equal(typeof parsed.schemaVersion !== 'undefined' || typeof parsed === 'object', true);

    // 加载到一个全新的空 taskdir。
    const loadedTaskdir = path.join(paths.root, 'loaded-task');
    const loadedConfig = JSON.stringify({
      taskdir: loadedTaskdir,
      workspace_root: paths.workspace,
      base_url: server.baseUrl,
      model: 'fake',
      model_timeout_ms: 5000,
    });
    loaded = binding.load(loadedConfig, envelope);
    // load 不重放事件：只能靠 task_status 判断状态（design §8.1 / dogfood #9）。
    assert.equal(binding.taskStatus(loaded), CODES.STATUS_DONE);

    // 加载后的 engine 能继续一轮，且带上第一轮上下文。
    const run = binding.continueTask(loaded, 'second');
    for (;;) {
      const polled = binding.pollEvent(run);
      if (polled.code === CODES.POLL_CLOSED) break;
      if (polled.code === CODES.POLL_EMPTY) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
    }
    binding.runDestroy(run);
    assert.equal(binding.taskStatus(loaded), CODES.STATUS_DONE);

    // 第二次模型请求应带上第一轮的 user/assistant 上下文。
    const secondMessages = JSON.stringify(server.requests.at(-1).body.messages);
    assert.match(secondMessages, /first/);
    assert.match(secondMessages, /first answer/);
    assert.match(secondMessages, /second/);
  } finally {
    if (loaded) binding.engineDestroy(loaded);
    source.dispose();
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

// ---- V1 壳能力接面 ----
const { SessionManager } = require('../src/session-manager');
const { SessionRegistry } = require('../src/session-registry');

function makeManager({ server, root, mutateConfig = (config) => config, posts = [] }) {
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const loaded = {
    config: mutateConfig({
      taskdir: path.join(root, 'legacy-task'),
      workspace,
      base_url: server.baseUrl,
      model: 'fake',
      image_support: false,
      approval_mode: '',
      mcp_servers: [],
      skill_dir: '',
      skill_enabled: true,
    }),
  };
  const registry = new SessionRegistry({
    userDataDir: path.join(root, 'userData'),
    defaultTaskdir: loaded.config.taskdir,
  });
  const manager = new SessionManager({
    binding: createBinding(),
    loaded,
    registry,
    workerPath: WORKER_PATH,
    post: (message) => posts.push(message),
    pollIntervalMs: 5,
  });
  manager.boot();
  return { manager, registry, workspace };
}

test('V1: two sessions keep separate taskdirs and the first continues after switching back', async () => {
  const server = await startFakeModel(({ index }) => textReply(`reply ${index}`));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-v1-sessions-'));
  const { manager } = makeManager({ server, root });
  try {
    await manager.current().startTurn('alpha first');
    const firstId = manager.list().activeId;

    const created = manager.create('beta');
    assert.equal(created.ok, true);
    assert.equal(manager.current().snapshot().status, CODES.STATUS_IDLE);
    await manager.current().startTurn('beta first');

    assert.equal(manager.activate(firstId).ok, true);
    assert.equal(manager.current().snapshot().status, CODES.STATUS_DONE);
    await manager.current().startTurn('alpha second');

    // 第三次请求属于会话 alpha：上下文里有 alpha，没有 beta。
    const lastMessages = JSON.stringify(server.requests.at(-1).body.messages);
    assert.match(lastMessages, /alpha first/);
    assert.match(lastMessages, /alpha second/);
    assert.doesNotMatch(lastMessages, /beta first/);
  } finally {
    manager.closeSession();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('V1: an image submitted with the goal reaches the model request', async () => {
  const server = await startFakeModel(() => textReply('I see one pixel.'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-v1-image-'));
  const imagePath = path.join(root, 'pixel.png');
  fs.writeFileSync(imagePath, ONE_PIXEL_PNG);
  const { manager } = makeManager({
    server,
    root,
    mutateConfig: (config) => ({ ...config, image_support: true }),
  });
  try {
    await manager.current().startTurn('describe the image', [
      { kind: 'path', path: imagePath, mime: 'image/png' },
    ]);
    assert.equal(manager.current().snapshot().status, CODES.STATUS_DONE);
    const body = JSON.stringify(server.requests[0].body.messages);
    assert.match(body, /describe the image/);
    assert.match(body, /data:image\/png;base64,/);

    // 第二轮继续带图走 continue_task_input。
    await manager.current().startTurn('and again', [{ kind: 'path', path: imagePath, mime: 'image/png' }]);
    assert.equal(server.requests.length, 2);
    assert.equal((JSON.stringify(server.requests[1].body.messages).match(/data:image\/png;base64,/g) || []).length, 2);
  } finally {
    manager.closeSession();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function gate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

test('V1: steer during a run is injected into the next model request', async () => {
  const hold = gate();
  const server = await startFakeModel(async ({ index }) => {
    if (index === 0) {
      await hold.promise;
      return toolReply('call-read', 'read_file', { path: 'note.txt' });
    }
    return textReply('ok, focusing on tests');
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-v1-steer-'));
  const { manager, workspace } = makeManager({
    server,
    root,
    mutateConfig: (config) => ({ ...config, approval_mode: 'full-access' }),
  });
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'hello');
  try {
    const session = manager.current();
    const turn = session.startTurn('read the note');
    await waitFor(() => server.requests.length === 1 && session.activeRun);
    assert.deepEqual(session.steer('please focus on tests'), { outcome: 'injected' });
    hold.open();
    await turn;

    assert.equal(server.requests.length, 2);
    assert.match(JSON.stringify(server.requests[1].body.messages), /please focus on tests/);
  } finally {
    manager.closeSession();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V1: queued inputs run after the current run; a cancelled one never runs', async () => {
  const hold = gate();
  const server = await startFakeModel(async ({ index }) => {
    if (index === 0) {
      await hold.promise;
    }
    return textReply(`answer ${index}`);
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-v1-queue-'));
  const posts = [];
  const { manager } = makeManager({ server, root, posts });
  try {
    const session = manager.current();
    const turn = session.startTurn('main goal');
    await waitFor(() => server.requests.length === 1);
    const one = session.enqueue('queued one');
    const two = session.enqueue('queued two');
    assert.equal(one.ok && two.ok, true);
    assert.deepEqual(
      session.queueSnapshot().map((item) => item.goal),
      ['queued one', 'queued two'],
    );
    assert.deepEqual(session.cancelQueued(two.id), { ok: true, removed: true });
    hold.open();
    await turn;

    assert.equal(server.requests.length, 2);
    assert.match(JSON.stringify(server.requests[1].body.messages), /queued one/);
    assert.doesNotMatch(JSON.stringify(server.requests.map((r) => r.body.messages)), /queued two/);
    const started = posts.filter((message) => message.type === 'run-started');
    assert.deepEqual(started.map((message) => message.goal), ['queued one']);
    const dones = posts.filter((message) => message.type === 'event' && message.envelope.event.type === 'done');
    assert.equal(dones.length, 2);
    assert.deepEqual(session.queueSnapshot(), []);
    assert.equal(session.turnPromise, null);
  } finally {
    manager.closeSession();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V1: steer that loses the terminal race is downgraded to a queue item id', async () => {
  const server = await startFakeModel(({ index }) => textReply(`answer ${index}`));
  const paths = makeWorkspace('mako-v1-steer-race-');
  const binding = createBinding();
  const engine = binding.engineCreate(
    JSON.stringify({
      taskdir: paths.taskdir,
      workspace_root: paths.workspace,
      base_url: server.baseUrl,
      model: 'fake',
      worker_path: WORKER_PATH,
    }),
  );
  let run = binding.submit(engine, 'first');
  try {
    for (;;) {
      const result = binding.pollEvent(run);
      if (result.code === CODES.POLL_CLOSED) break;
      if (result.code === CODES.POLL_EMPTY) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const id = binding.steer(run, 'arrived too late');
    assert.notEqual(id, binding.STEER_INJECTED);
    binding.runDestroy(run);
    run = binding.nextRun(engine);
    assert.ok(run, 'core started the downgraded input as the next run');
    for (;;) {
      const result = binding.pollEvent(run);
      if (result.code === CODES.POLL_CLOSED) break;
      if (result.code === CODES.POLL_EMPTY) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.match(JSON.stringify(server.requests.at(-1).body.messages), /arrived too late/);
  } finally {
    if (run) binding.runDestroy(run);
    binding.engineDestroy(engine);
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

async function runWriteTurn(approvalMode) {
  const server = await startFakeModel(({ index }) =>
    index === 0
      ? toolReply('call-mode', 'write_file', { path: 'mode.txt', content: approvalMode })
      : textReply('written'),
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `mako-v1-mode-${approvalMode}-`));
  const posts = [];
  const { manager, registry, workspace } = makeManager({ server, root, posts });
  try {
    const result = manager.setApprovalMode(registry.activeId(), approvalMode);
    assert.deepEqual(result, { ok: true, applied: true });
    const session = manager.current();
    const turn = session.startTurn('write the mode file');
    const types = () => posts.filter((m) => m.type === 'event').map((m) => m.envelope.event.type);
    await waitFor(() => types().includes('need_confirm') || types().includes('done'));
    if (types().includes('need_confirm') && !types().includes('done')) {
      session.decide('call-mode', 'approve');
    }
    await turn;
    return { types: types(), written: fs.existsSync(path.join(workspace, 'mode.txt')) };
  } finally {
    manager.closeSession();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('V1: full-access runs write_file without asking; on-request asks first', async () => {
  const full = await runWriteTurn('full-access');
  assert.equal(full.types.includes('need_confirm'), false);
  assert.equal(full.written, true);

  const onRequest = await runWriteTurn('on-request');
  assert.equal(onRequest.types.includes('need_confirm'), true);
  assert.equal(onRequest.written, true);
});

test('V1: without a reachable worker the tool fails as an error result, matching the startup diagnostic', async () => {
  const { resolveWorker, workerDiagnostic } = require('../src/runtime-paths');
  const worker = resolveWorker({ env: { MAKO_WORKER_PATH: '/nonexistent/mako-worker' }, devRoots: [], exists: fs.existsSync });
  assert.equal(workerDiagnostic(worker).code, 'worker-missing');

  const server = await startFakeModel(({ index }) =>
    index === 0 ? toolReply('call-w', 'write_file', { path: 'y.txt', content: 'y' }) : textReply('done'),
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-v1-noworker-'));
  const posts = [];
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'x.txt'), 'x');
  const session = new Session({
    binding: createBinding(),
    config: {
      taskdir: path.join(root, 'task'),
      workspace_root: workspace,
      base_url: server.baseUrl,
      model: 'fake',
      approval_mode: 'full-access',
      worker_path: worker.tried[0],
    },
    pollIntervalMs: 5,
    onEvent: (envelope) => posts.push(envelope.event),
  });
  session.open();
  try {
    await session.startTurn('write y');
    const result = posts.find((event) => event.type === 'action_result');
    assert.ok(result, 'an action_result was emitted');
    assert.equal(result.is_error, true);
  } finally {
    session.dispose();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V1: a disabled MCP server is filtered out and the enabled flag never reaches core', () => {
  const { toCoreConfig } = require('../src/config');
  const paths = makeWorkspace('mako-v1-mcp-');
  const binding = createBinding();
  const shellConfig = {
    taskdir: paths.taskdir,
    workspace: paths.workspace,
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake',
    mcp_servers: [{ name: 'off', command: 'definitely-not-a-binary', enabled: false }],
    skill_dir: path.join(paths.root, 'no-such-skill'),
    skill_enabled: false,
  };
  try {
    // 原样（未剥除 enabled）交给 core 会被 deny_unknown_fields 拒绝——证明过滤是必要的。
    assert.throws(
      () =>
        binding.engineCreate(
          JSON.stringify({ taskdir: paths.taskdir, workspace_root: paths.workspace, mcp_servers: shellConfig.mcp_servers }),
        ),
      /enabled|unknown field/,
    );
    const engine = binding.engineCreate(JSON.stringify(toCoreConfig(shellConfig)));
    binding.engineDestroy(engine);
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});
