'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createBinding, CODES } = require('../src/binding');
const { createCredentials } = require('../src/credentials');
const { loadConfig } = require('../src/config');
const { testModelConnection } = require('../src/model-connection');
const { RuntimeController, RUNTIME_STATES } = require('../src/runtime');
const { resolveCoreLibrary, resolveWorker } = require('../src/runtime-paths');
const { SessionManager } = require('../src/session-manager');
const { SessionRegistry } = require('../src/session-registry');
const { startFakeModel, textReply, waitFor } = require('./fake-model-server');

const WORKER_PATH = path.resolve(
  __dirname,
  '../../mako-core/target/release',
  process.platform === 'win32' ? 'mako-worker.exe' : 'mako-worker',
);

let ambientKey;
let hadAmbientKey = false;

test.before(() => {
  hadAmbientKey = Object.prototype.hasOwnProperty.call(process.env, 'MAKO_API_KEY');
  ambientKey = process.env.MAKO_API_KEY;
  delete process.env.MAKO_API_KEY;
});

test.after(() => {
  if (hadAmbientKey) {
    process.env.MAKO_API_KEY = ambientKey;
  } else {
    delete process.env.MAKO_API_KEY;
  }
});

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mako-onboarding-'));
}

function writeConfig(configPath, root, overrides = {}) {
  const config = {
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake-model',
    taskdir: path.join(root, 'task'),
    workspace: path.join(root, 'workspace'),
    mcp_servers: [],
    skill_dir: '',
    skill_enabled: true,
    ...overrides,
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  fs.mkdirSync(config.workspace, { recursive: true });
  return config;
}

function makeHarness({ root, config = {} } = {}) {
  const base = root || tempRoot();
  const configPath = path.join(base, 'mako.config.json');
  const authPath = path.join(base, 'auth.json');
  const env = {};
  const messages = [];
  let bindingCreations = 0;
  writeConfig(configPath, base, config);

  const credentials = createCredentials({ authPath, env });
  const controller = new RuntimeController({
    userDataDir: base,
    configPath,
    credentials,
    loadConfig,
    createBinding: (options) => {
      bindingCreations += 1;
      return createBinding(options);
    },
    SessionManager,
    SessionRegistry,
    resolveCoreLibrary: () => ({ path: resolveCoreLibrary().path, tried: [] }),
    resolveWorker: () => ({ path: WORKER_PATH, tried: [] }),
    workerDiagnostic: () => null,
    emit: (message) => messages.push(message),
    runtimeSearch: () => ({ resourcesPath: null }),
  });

  return {
    root: base,
    configPath,
    authPath,
    env,
    credentials,
    controller,
    messages,
    bindingCreations: () => bindingCreations,
  };
}

function eventOf(messages, type) {
  for (const message of messages) {
    if (message.type === 'event' && message.envelope?.event?.type === type) {
      return message.envelope.event;
    }
  }
  return null;
}

async function closeHarness(harness, server) {
  if (harness.controller) {
    await harness.controller.shutdown({ timeoutMs: 2000 }).catch(() => {});
  }
  if (server) {
    await server.close().catch(() => {});
  }
  fs.rmSync(harness.root, { recursive: true, force: true });
}

test('missing credential blocks runtime; saving auth (0600) enables a real core turn', async () => {
  const server = await startFakeModel(() => textReply('hello from the real core'));
  const harness = makeHarness({ config: { base_url: server.baseUrl, model: 'fake-model' } });
  const key = 'auth-file-secret-key';

  try {
    const booted = harness.controller.boot();
    assert.equal(booted.runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);
    assert.equal(harness.controller.getManager(), null);
    assert.equal(harness.bindingCreations(), 0);

    const blocked = harness.controller.ensureRuntimeForSubmit();
    assert.equal(blocked.ok, false);
    assert.equal(blocked.action, RUNTIME_STATES.NEEDS_CREDENTIAL);
    assert.equal(harness.bindingCreations(), 0);

    const saved = harness.controller.saveModelAccess({
      baseUrl: server.baseUrl,
      model: 'fake-model',
      key,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.savedKey, true);
    assert.equal(saved.applied, false);
    assert.equal(fs.statSync(harness.authPath).mode & 0o777, 0o600);

    const retried = await harness.controller.retryModelAccess();
    assert.equal(retried.ok, true);
    assert.equal(harness.controller.state().runtimeState, RUNTIME_STATES.READY);
    assert.ok(harness.controller.getManager());
    assert.equal(Object.prototype.hasOwnProperty.call(process.env, 'MAKO_API_KEY'), false);

    const ready = harness.controller.ensureRuntimeForSubmit();
    assert.equal(ready.ok, true);
    const session = harness.controller.getManager().current();
    await session.startTurn('hello core');

    assert.equal(session.snapshot().status, CODES.STATUS_DONE);
    const done = eventOf(harness.messages, 'done');
    assert.equal(done.answer, 'hello from the real core');
    assert.ok(eventOf(harness.messages, 'text_delta'));
    assert.equal(server.requests.length, 1);
    assert.match(JSON.stringify(server.requests[0].body.messages), /hello core/);
    assert.equal(JSON.stringify(server.requests[0].body).includes(key), false);
    assert.equal(Object.prototype.hasOwnProperty.call(process.env, 'MAKO_API_KEY'), false);
  } finally {
    await closeHarness(harness, server);
  }
});

test('saving while a turn runs leaves the engine intact; idle retry rebuilds and replays the goal', async () => {
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const server = await startFakeModel(async ({ index }) => {
    if (index === 0) {
      await hold;
      return textReply('first turn finished');
    }
    return textReply('replayed goal finished');
  });
  const harness = makeHarness({ config: { base_url: server.baseUrl, model: 'fake-model' } });
  const key = 'auth-file-secret-key';

  try {
    assert.equal(harness.credentials.save(key).saved, true);
    harness.controller.boot();
    assert.equal(harness.controller.state().runtimeState, RUNTIME_STATES.READY);
    const manager = harness.controller.getManager();
    const firstSession = manager.current();
    const firstTurn = firstSession.startTurn('slow goal');
    await waitFor(() => server.requests.length === 1);

    const saved = harness.controller.saveModelAccess({
      baseUrl: server.baseUrl,
      model: 'fake-model-2',
      key,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.applied, false);
    assert.equal(harness.controller.getManager(), manager);
    assert.equal(harness.controller.state().runtimeStale, true);

    const refused = await harness.controller.retryModelAccess();
    assert.equal(refused.ok, false);
    assert.equal(refused.action, 'requires-cancel');
    assert.equal(harness.controller.getManager(), manager);

    release();
    await firstTurn;
    assert.equal(firstSession.snapshot().status, CODES.STATUS_DONE);
    assert.equal(harness.controller.getManager(), manager);
    assert.equal(harness.controller.recentGoals.get(manager.activeId).text, 'slow goal');

    const retried = await harness.controller.retryModelAccess();
    assert.equal(retried.ok, true);
    assert.equal(retried.action, 'submitted');
    assert.equal(harness.controller.getManager(), manager);
    assert.notEqual(manager.current(), firstSession);

    await waitFor(
      () =>
        manager.current().snapshot().status === CODES.STATUS_DONE &&
        harness.messages.filter(
          (message) =>
            message.type === 'event' && message.envelope?.event?.type === 'done',
        ).length === 2,
      { timeoutMs: 15000 },
    );
    assert.match(JSON.stringify(server.requests[1].body.messages), /slow goal/);
    assert.equal(harness.controller.state().runtimeStale, false);
  } finally {
    release();
    await closeHarness(harness, server);
  }
});

function startStatusServer(status, body) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      requests.push({
        body: raw,
        authorization: request.headers.authorization,
      });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          }),
      });
    });
  });
}

test('connection test is minimal, classifies status, redacts the key and never builds an engine', async () => {
  const server = await startStatusServer(401, '{"error":"denied"}');
  const harness = makeHarness();
  const key = 'sk-connection-secret-value';

  try {
    harness.controller.boot();
    assert.equal(harness.controller.state().runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);

    const result = await harness.controller.testModelAccess({
      baseUrl: server.baseUrl,
      model: ' fake-model ',
      key,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 401);
    assert.equal(result.kind, 'auth_failed');
    assert.equal(result.message.includes(key), false);
    assert.equal(harness.controller.getManager(), null);
    assert.equal(harness.bindingCreations(), 0);

    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].authorization, `Bearer ${key}`);
    const body = JSON.parse(server.requests[0].body);
    assert.deepEqual(body, {
      model: 'fake-model',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
    });
    for (const forbidden of ['workspace', 'taskdir', 'TaskMemo', 'history', 'tools']) {
      assert.equal(server.requests[0].body.includes(forbidden), false);
    }
  } finally {
    await closeHarness(harness, server);
  }

  const timeoutKey = 'sk-timeout-secret-value';
  const timeout = await testModelConnection({
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'fake-model',
    apiKey: timeoutKey,
    timeoutMs: 10,
    fetchImpl: (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error(`aborted ${timeoutKey}`);
          error.name = 'AbortError';
          reject(error);
        });
      }),
  });
  assert.equal(timeout.kind, 'timeout');
  assert.equal(timeout.status, null);
  assert.equal(timeout.message.includes(timeoutKey), false);
});

test('a legacy core error stays unstructured and the reducer does not fabricate K5 fields', async () => {
  const probe = await startStatusServer(200, '{}');
  const unusedBaseUrl = probe.baseUrl;
  await probe.close();

  const harness = makeHarness({ config: { base_url: unusedBaseUrl, model: 'fake-model' } });
  const key = 'auth-file-secret-key';

  try {
    assert.equal(harness.credentials.save(key).saved, true);
    harness.controller.boot();
    assert.equal(harness.controller.state().runtimeState, RUNTIME_STATES.READY);

    const session = harness.controller.getManager().current();
    await session.startTurn('this endpoint is gone');
    const error = eventOf(harness.messages, 'error');
    assert.ok(error);
    assert.equal(typeof error.message, 'string');

    const hasReason = Object.prototype.hasOwnProperty.call(error, 'reason');
    if (hasReason) {
      assert.equal(typeof error.reason, 'string');
      assert.equal(
        Object.prototype.hasOwnProperty.call(error, 'http_status'),
        true,
      );
    } else {
      assert.equal(Object.prototype.hasOwnProperty.call(error, 'retryable'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(error, 'http_status'), false);
    }

    const conversation = await import(
      pathToFileURL(
        path.join(__dirname, '..', 'src', 'renderer', 'state', 'conversation.mjs'),
      ).href
    );
    const errors = await import(
      pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'lib', 'errors.mjs')).href
    );
    const state = conversation.conversationReducer(
      conversation.initialConversationState,
      { type: 'event', envelope: { event: { type: 'error', ...error } } },
    );
    const item = state.items.at(-1);
    assert.equal(item.kind, 'error');
    assert.equal(item.message, error.message);
    if (hasReason) {
      assert.equal(item.reason, error.reason);
      assert.equal(item.httpStatus, error.http_status);
      assert.equal(errors.hasStructuredError(item), true);
    } else {
      assert.equal('reason' in item, false);
      assert.equal('httpStatus' in item, false);
      assert.equal(errors.hasStructuredError(item), false);
    }
  } finally {
    await closeHarness(harness, null);
  }
});

