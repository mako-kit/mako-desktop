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
const { fetchModelCatalog } = require('../src/model-catalog');
const { RuntimeController, RUNTIME_STATES } = require('../src/runtime');
const { resolveCoreLibrary } = require('../src/runtime-paths');
const { SessionManager } = require('../src/session-manager');
const { SessionRegistry } = require('../src/session-registry');
const { contentReply, startFakeModel, textReply, waitFor } = require('./fake-model-server');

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

function makeHarness({ root, config = {}, initializeConfig = true } = {}) {
  const base = root || tempRoot();
  const configPath = path.join(base, 'mako.config.json');
  const authPath = path.join(base, 'auth.json');
  const env = {};
  const messages = [];
  let bindingCreations = 0;
  if (initializeConfig || !fs.existsSync(configPath)) {
    writeConfig(configPath, base, config);
  }

  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`encrypted:${value}`, 'utf8'),
    decryptString: (value) => value.toString('utf8').slice('encrypted:'.length),
  };
  const credentials = createCredentials({
    userDataDir: base,
    authPath,
    env,
    safeStorage,
    platform: 'darwin',
  });
  const controller = new RuntimeController({
    userDataDir: base,
    configPath,
    credentials,
    loadConfig: (options) => loadConfig({ ...options, env }),
    createBinding: (options) => {
      bindingCreations += 1;
      return createBinding(options);
    },
    SessionManager,
    SessionRegistry,
    resolveCoreLibrary: () => ({ path: resolveCoreLibrary().path, tried: [] }),
    emit: (message) => messages.push(message),
    runtimeSearch: () => ({ resourcesPath: null }),
  });

  return {
    root: base,
    configPath,
    authPath,
    credentialStorePath: credentials.storePath,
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

test('missing credential blocks runtime; saving encrypted credentials enables a real core turn', async () => {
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
    assert.equal(fs.statSync(harness.credentialStorePath).mode & 0o777, 0o600);
    const encrypted = fs.readFileSync(harness.credentialStorePath, 'utf8');
    assert.equal(encrypted.includes(key), false);
    assert.match(encrypted, /electron-safe-storage-v1/);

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

test('structured text and image content reaches Desktop through the real core', async () => {
  const server = await startFakeModel(() => contentReply([
    { type: 'text', text: 'Created locally' },
    { type: 'image_url', image_url: { url: 'https://cdn.example/output?id=42' } },
  ]));
  const harness = makeHarness({ config: { base_url: server.baseUrl, model: 'fake-model' } });
  try {
    assert.equal(harness.credentials.save('fake-structured-key').saved, true);
    assert.equal(harness.controller.boot().runtimeState, RUNTIME_STATES.READY);
    await harness.controller.getManager().current().startTurn('create an image');
    const answer = eventOf(harness.messages, 'done').answer;
    assert.equal(
      answer,
      'Created locally\n\n![Generated image](<https://cdn.example/output?id=42>)',
    );
    assert.ok(eventOf(harness.messages, 'text_delta'));
  } finally {
    await closeHarness(harness, server);
  }
});

test('unsupported structured content reports its exact response part', async () => {
  const server = await startFakeModel(() => contentReply([
    { type: 'audio', audio_url: { url: 'https://cdn.example/output.mp3' } },
  ]));
  const harness = makeHarness({ config: { base_url: server.baseUrl, model: 'fake-model' } });
  try {
    assert.equal(harness.credentials.save('fake-unsupported-key').saved, true);
    assert.equal(harness.controller.boot().runtimeState, RUNTIME_STATES.READY);
    await harness.controller.getManager().current().startTurn('create unsupported content');
    const error = eventOf(harness.messages, 'error');
    assert.match(error.message, /unsupported assistant content\[0\] type "audio"/);
    assert.equal(eventOf(harness.messages, 'done'), null);
  } finally {
    await closeHarness(harness, server);
  }
});

test('saved connection key survives editor reload, new sessions, and application restart', async () => {
  const server = await startFakeModel(() => textReply('credential applied'));
  const harness = makeHarness({ config: { base_url: server.baseUrl, model: 'fake-model' } });
  const keyA = 'fake-editor-key-a';
  const keyB = 'fake-editor-key-b';
  let restarted = null;

  try {
    assert.equal(harness.controller.boot().runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);
    const payload = {
      name: 'Fake Provider',
      baseUrl: server.baseUrl,
      model: 'fake-model',
      reasoningEffortSupport: 'unknown',
    };

    const savedA = harness.controller.saveModelConnection({ ...payload, apiKey: keyA });
    assert.equal(savedA.savedKey, true);
    assert.equal(savedA.becameCurrent, true);
    assert.equal(savedA.applied, true);
    assert.equal(harness.controller.state().runtimeState, RUNTIME_STATES.READY);
    const connectionId = savedA.connection.id;
    assert.equal(harness.controller.getModelConnections().currentId, connectionId);
    const firstOpen = harness.controller.getModelCredential(connectionId);
    assert.equal(firstOpen.ok, true);
    assert.equal(firstOpen.key === keyA, true);

    const reopened = harness.controller.getModelCredential(connectionId);
    assert.equal(reopened.key === keyA, true);
    const savedB = harness.controller.saveModelConnection({
      ...payload,
      id: connectionId,
      apiKey: keyB,
    });
    assert.equal(savedB.savedKey, true);
    const secondOpen = harness.controller.getModelCredential(connectionId);
    assert.equal(secondOpen.key === keyB, true);
    assert.equal(secondOpen.key === keyA, false);
    const encrypted = fs.readFileSync(harness.credentialStorePath, 'utf8');
    assert.equal(encrypted.includes(keyA), false);
    assert.equal(encrypted.includes(keyB), false);

    assert.equal(harness.controller.ensureRuntimeForSubmit().ok, true);
    const manager = harness.controller.getManager();
    const created = manager.create('credential-b');
    assert.equal(created.ok, true);
    assert.equal(manager.registry.get(created.id).modelSnapshot.connectionId, connectionId);
    await manager.current().startTurn('verify credential');

    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].headers.authorization === `Bearer ${keyB}`, true);
    assert.equal(server.requests[0].headers.authorization === `Bearer ${keyA}`, false);

    await harness.controller.shutdown({ timeoutMs: 2000 });
    restarted = makeHarness({ root: harness.root, initializeConfig: false });
    assert.equal(restarted.controller.boot().runtimeState, RUNTIME_STATES.READY);
    const restartedManager = restarted.controller.getManager();
    const afterRestart = restartedManager.create('after-restart');
    assert.equal(afterRestart.ok, true);
    assert.equal(
      restartedManager.registry.get(afterRestart.id).modelSnapshot.connectionId,
      connectionId,
    );
    await restartedManager.current().startTurn('verify restart credential');
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[1].headers.authorization === `Bearer ${keyB}`, true);
    assert.equal(server.requests[1].headers.authorization === `Bearer ${keyA}`, false);
  } finally {
    await closeHarness(restarted || harness, server);
  }
});

test('environment override is explicit while the connection key remains editable', async () => {
  const server = await startFakeModel(() => textReply('environment applied'));
  const harness = makeHarness({ config: { base_url: server.baseUrl, model: 'fake-model' } });
  const storedKey = 'fake-stored-key';
  const environmentKey = 'fake-environment-key';

  try {
    harness.env.MAKO_API_KEY = environmentKey;
    assert.equal(harness.controller.boot().runtimeState, RUNTIME_STATES.READY);
    const connection = harness.controller.getModelConnections().connections[0];
    const saved = harness.controller.saveModelConnection({
      id: connection.id,
      name: connection.name,
      baseUrl: server.baseUrl,
      model: 'fake-model',
      reasoningEffortSupport: connection.reasoningEffortSupport,
      apiKey: storedKey,
    });
    assert.equal(saved.savedKey, true);
    assert.match(saved.warning, /环境变量/);

    const edited = harness.controller.getModelCredential(connection.id);
    assert.equal(edited.envOverride, true);
    assert.equal(edited.key === storedKey, true);
    const listed = harness.controller.getModelConnections().connections[0];
    assert.equal(listed.credentialStatus.source, 'env');

    const manager = harness.controller.getManager();
    const created = manager.create('environment-override');
    assert.equal(created.ok, true);
    await manager.current().startTurn('verify environment override');
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].headers.authorization === `Bearer ${environmentKey}`, true);
    assert.equal(server.requests[0].headers.authorization === `Bearer ${storedKey}`, false);
  } finally {
    delete harness.env.MAKO_API_KEY;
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

function startStatusServer(status, body, { basePath = '/v1' } = {}) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      requests.push({
        body: raw,
        method: request.method,
        url: request.url,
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
        baseUrl: `http://127.0.0.1:${port}${basePath}`,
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

test('gateway URL resolution is identical for model catalog and real core requests', async () => {
  const cases = [
    ['', '/v1/models', '/v1/chat/completions'],
    ['/', '/v1/models', '/v1/chat/completions'],
    ['/openai', '/openai/v1/models', '/openai/v1/chat/completions'],
    ['/openai/v1', '/openai/v1/models', '/openai/v1/chat/completions'],
    ['/openai/chat/completions', '/openai/models', '/openai/chat/completions'],
  ];

  for (const [basePath, expectedModels, expectedChat] of cases) {
    const server = await startStatusServer(
      404,
      JSON.stringify({ error: 'Not Found', message: `Route ${expectedChat} not found` }),
      { basePath },
    );
    const harness = makeHarness({ config: { base_url: server.baseUrl, model: 'fake-model' } });
    try {
      assert.equal(harness.credentials.save('fake-route-key').saved, true);
      assert.equal(harness.controller.boot().runtimeState, RUNTIME_STATES.READY);
      const connection = harness.controller.getModelConnections().connections[0];
      const catalog = await harness.controller.fetchModels({
        id: connection.id,
        baseUrl: connection.baseUrl,
      });
      assert.equal(catalog.kind, 'models_unsupported');
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].method, 'GET');
      assert.equal(server.requests[0].url, expectedModels);

      server.requests.length = 0;
      await harness.controller.getManager().current().startTurn('verify exact route');
      assert.equal(server.requests.length > 0, true);
      assert.equal(
        server.requests.every(
          (request) => request.method === 'POST' && request.url === expectedChat,
        ),
        true,
      );
      const error = eventOf(harness.messages, 'error');
      assert.equal(error.reason, 'internal');
      assert.equal(error.http_status, 404);
      assert.match(error.message, new RegExp(expectedChat.replaceAll('/', '\\/')));
    } finally {
      await closeHarness(harness, server);
    }
  }
});

test('connection test uses GET /models, classifies status, and never builds an engine', async () => {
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
    assert.equal(server.requests[0].method, 'GET');
    assert.equal(server.requests[0].url, '/v1/models');
    assert.equal(server.requests[0].authorization, `Bearer ${key}`);
    assert.equal(server.requests[0].body, '');
    for (const forbidden of ['workspace', 'taskdir', 'TaskMemo', 'history', 'tools']) {
      assert.equal(server.requests[0].body.includes(forbidden), false);
    }
  } finally {
    await closeHarness(harness, server);
  }

  const timeoutKey = 'sk-timeout-secret-value';
  const timeout = await fetchModelCatalog({
    baseUrl: 'http://127.0.0.1:1/v1',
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

