'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createBinding, CODES } = require('../src/binding');
const { toCoreConfig } = require('../src/config');
const { Session } = require('../src/session');
const { DesktopHostTools, TOOL_NAMES } = require('../src/host-tools');
const { startFakeModel, textReply, toolReply, waitFor } = require('./fake-model-server');

process.env.MAKO_API_KEY = 'integration-test-key';

function makeWorkspace(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return { root, workspace, taskdir: path.join(root, 'task') };
}

function makeSession({ server, taskdir, workspace, onEvent = () => {} }) {
  const hostTools = new DesktopHostTools({ workspaceRoot: workspace });
  const session = new Session({
    binding: createBinding(),
    hostTools,
    config: {
      taskdir,
      base_url: server.baseUrl,
      model: 'fake',
      model_timeout_ms: 5000,
      decision_timeout_ms: 5000,
      builtin_tools: false,
      allowed_tools: hostTools.toolNames,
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
      return toolReply('call-write', TOOL_NAMES.WRITE, {
        path: 'confirmed.txt',
        content: 'written',
        expected_sha256: null,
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
      base_url: server.baseUrl,
      model: 'fake',
      model_timeout_ms: 5000,
      builtin_tools: false,
      allowed_tools: source.hostTools.toolNames,
    });
    loaded = binding.loadRegistered(
      loadedConfig,
      envelope,
      JSON.stringify(source.hostTools.manifest),
    );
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
  const posts = [];
  const { manager } = makeManager({
    server,
    root,
    posts,
    mutateConfig: (config) => ({
      ...config,
      image_support: true,
      // The fake gateway has a declared window; do not rely on core's conservative compatibility guard.
      model_context_profiles: {
        fake: {
          effective_context_tokens: 16_384,
          reserved_output_tokens: 1_024,
          estimator_id: 'fake-compat-bytes-v1',
          safety_margin_tokens: 256,
        },
      },
    }),
  });
  try {
    await manager.current().startTurn('describe the image', [
      { kind: 'path', path: imagePath, mime: 'image/png' },
    ]);
    assert.equal(
      manager.current().snapshot().status,
      CODES.STATUS_DONE,
      JSON.stringify(posts),
    );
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
      return toolReply('call-read', TOOL_NAMES.READ, { path: 'note.txt' });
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
      base_url: server.baseUrl,
      model: 'fake',
      builtin_tools: false,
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
      ? toolReply('call-mode', TOOL_NAMES.WRITE, {
          path: 'mode.txt',
          content: approvalMode,
          expected_sha256: null,
        })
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

test('V1: full-access runs host write without asking; on-request asks first', async () => {
  const full = await runWriteTurn('full-access');
  assert.equal(full.types.includes('need_confirm'), false);
  assert.equal(full.written, true);

  const onRequest = await runWriteTurn('on-request');
  assert.equal(onRequest.types.includes('need_confirm'), true);
  assert.equal(onRequest.written, true);
});

function assertStandardToolExchange(body, expected) {
  assert.ok(Array.isArray(body.messages), 'model request messages must be an array');
  const assistantIndex = body.messages.findIndex((message) =>
    message.role === 'assistant' &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.some((call) => call.id === expected.id));
  assert.notEqual(assistantIndex, -1, `missing assistant.tool_calls for ${expected.id}`);
  const assistant = body.messages[assistantIndex];
  assert.equal(assistant.tool_calls.length, 1, `unexpected tool call count for ${expected.id}`);
  const call = assistant.tool_calls[0];
  assert.equal(call.id, expected.id);
  assert.equal(call.type, 'function');
  assert.equal(call.function?.name, expected.name);
  assert.deepEqual(JSON.parse(call.function?.arguments), expected.arguments);

  const tool = body.messages[assistantIndex + 1];
  assert.equal(tool?.role, 'tool', `missing role:tool result for ${expected.id}`);
  assert.equal(tool.tool_call_id, expected.id);
  assert.equal(typeof tool.content, 'string');
  const result = JSON.parse(tool.content);
  expected.assertContent(result);
}

test('host-tools file, local test fetch, and no-shell exec complete through the real C ABI', async () => {
  const contentServer = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"source":"local"}');
  });
  await new Promise((resolve, reject) => {
    contentServer.once('error', reject);
    contentServer.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${contentServer.address().port}`;
  const program = path.basename(process.execPath);
  const protocolFailures = [];
  const exchanges = [
    {
      id: 'call-write',
      name: TOOL_NAMES.WRITE,
      arguments: { path: 'host.txt', content: 'host', expected_sha256: null },
      assertContent(content) {
        assert.equal(content.path, 'host.txt');
        assert.equal(content.bytes, 4);
        assert.equal(content.created, true);
        assert.match(content.sha256, /^[0-9a-f]{64}$/);
      },
    },
    {
      id: 'call-fetch',
      name: TOOL_NAMES.FETCH,
      arguments: { url: `${origin}/data` },
      assertContent(content) {
        assert.deepEqual(content, {
          url: `${origin}/data`,
          status: 200,
          content_type: 'application/json',
          body: '{"source":"local"}',
          truncated: false,
        });
      },
    },
    {
      id: 'call-exec',
      name: TOOL_NAMES.EXEC,
      arguments: {
        program,
        args: ['-e', 'process.stdout.write("exec-ok")'],
        cwd: '.',
        timeout_ms: 5000,
      },
      assertContent(content) {
        assert.equal(content.exit_code, 0);
        assert.equal(content.signal, null);
        assert.equal(content.stdout, 'exec-ok');
        assert.equal(content.stderr, '');
        assert.equal(content.truncated, false);
        assert.ok(Number.isInteger(content.duration_ms) && content.duration_ms >= 0);
      },
    },
  ];
  const server = await startFakeModel(({ body, index }) => {
    if (index === 0) {
      return toolReply(exchanges[0].id, exchanges[0].name, exchanges[0].arguments);
    }
    const completed = exchanges[index - 1];
    try {
      assertStandardToolExchange(body, completed);
    } catch (error) {
      protocolFailures.push({
        requestIndex: index,
        message: error.message,
        messages: body.messages,
      });
      throw error;
    }
    if (index < exchanges.length) {
      const next = exchanges[index];
      return toolReply(next.id, next.name, next.arguments);
    }
    return textReply('all host tools completed');
  });
  const paths = makeWorkspace('mako-host-integration-');
  const hostTools = new DesktopHostTools({
    workspaceRoot: paths.workspace,
    allowedOrigins: [origin],
    execAllowlist: [program],
    networkOptions: { allowHttpForTests: true, allowPrivateForTests: true },
    processOptions: { env: { PATH: path.dirname(process.execPath) } },
  });
  const events = [];
  const hostStates = [];
  let session;
  session = new Session({
    binding: createBinding(),
    hostTools,
    config: {
      ...toCoreConfig({
        taskdir: paths.taskdir,
        workspace: paths.workspace,
        base_url: server.baseUrl,
        model: 'fake',
        approval_mode: 'full-access',
      }, { hostToolNames: hostTools.toolNames }),
      model_timeout_ms: 5000,
      decision_timeout_ms: 5000,
    },
    pollIntervalMs: 5,
    onEvent: (envelope) => {
      events.push(envelope.event);
      if (envelope.event.type === 'need_confirm') {
        setTimeout(() => session.decide(envelope.event.call_id, 'approve'), 0);
      }
    },
    onHostToolState: (state) => hostStates.push(state),
  });
  session.open();
  try {
    await session.startTurn('exercise host tools');
    assert.deepEqual(protocolFailures, [], JSON.stringify(protocolFailures, null, 2));
    assert.equal(fs.readFileSync(path.join(paths.workspace, 'host.txt'), 'utf8'), 'host');
    assert.equal(events.filter((event) => event.type === 'action_result').length, 3);
    assert.ok(events.some(
      (event) => event.type === 'need_confirm' && event.tool === TOOL_NAMES.EXEC,
    ));
    assert.equal(events.at(-1).type, 'done');
    assert.equal(events.at(-1).answer, 'all host tools completed');
    assert.equal(hostStates.filter((state) => state.state === 'running').length, 3);
    assert.equal(hostStates.filter((state) => state.state === 'completed').length, 3);
    const context = JSON.stringify(server.requests.at(-1).body.messages);
    assert.match(context, /local/);
    assert.match(context, /exec-ok/);
  } finally {
    session.dispose();
    contentServer.closeAllConnections?.();
    await new Promise((resolve) => contentServer.close(resolve));
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('V1: legacy MCP and skill settings never enter the pure core config', () => {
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
    const coreConfig = toCoreConfig(shellConfig);
    assert.equal(Object.hasOwn(coreConfig, 'workspace_root'), false);
    assert.equal(Object.hasOwn(coreConfig, 'mcp_servers'), false);
    assert.equal(Object.hasOwn(coreConfig, 'skill_dir'), false);
    const engine = binding.engineCreate(JSON.stringify(coreConfig));
    binding.engineDestroy(engine);
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});
