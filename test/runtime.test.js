'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaultConfigPath, loadConfig } = require('../src/config');
const { createCredentials } = require('../src/credentials');
const { RuntimeController, RUNTIME_STATES } = require('../src/runtime');
const { Session } = require('../src/session');
const { CODES } = require('../src/binding');

const TEST_KEY = 'runtime-test-secret-key';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mako-runtime-'));
}

function baseConfig(root, overrides = {}) {
  return {
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake',
    taskdir: path.join(root, 'task'),
    workspace: path.join(root, 'workspace'),
    mcp_servers: [],
    skill_dir: '',
    skill_enabled: true,
    ...overrides,
  };
}

function writeConfig(configPath, value) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(value, null, 2));
}

function memoryCredentials({ key = TEST_KEY, source = 'auth', saveResult } = {}) {
  let current = { key, source };
  const saves = [];
  return {
    storePath: '/tmp/mako-runtime-user-data/credentials.enc.json',
    saves,
    resolve() {
      return { ...current };
    },
    readStored() {
      return current.source === 'env'
        ? { key: null, source: 'missing' }
        : { key: current.key, source: current.key ? 'secure-store' : 'missing' };
    },
    describe() {
      return current.key
        ? {
            source: current.source,
            envPreferred: current.source === 'env',
            label: current.source === 'env' ? '来自环境变量 MAKO_API_KEY' : '已保存 · sk-***test',
            masked: current.source === 'env' ? null : 'sk-***test',
          }
        : { source: current.source, envPreferred: false, label: '未配置', masked: null };
    },
    save(nextKey) {
      saves.push(nextKey);
      if (saveResult && saveResult.ok === false) {
        return saveResult;
      }
      current = { key: nextKey.trim(), source: 'auth' };
      return saveResult || { ok: true, saved: true };
    },
    setKey(nextKey, nextSource = 'auth') {
      current = { key: nextKey, source: nextSource };
    },
  };
}

function makeHarness({
  key = TEST_KEY,
  config = null,
  configText = null,
  coreMissing = false,
  credentials = null,
  fetchImpl = undefined,
} = {}) {
  const root = tempRoot();
  const configPath = path.join(root, 'mako.config.json');
  if (configText !== null) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(configPath, configText);
  } else {
    writeConfig(configPath, config || baseConfig(root));
  }

  const credentialsState = credentials || memoryCredentials({ key });
  const messages = [];
  const managerInstances = [];
  const engineKeys = [];
  const runtimeSearch = { resourcesPath: null };

  const binding = {
    engineCreateWithApiKey(configJson, apiKey) {
      engineKeys.push(apiKey);
      return { configJson };
    },
  };

  class FakeRegistry {
    constructor(options) {
      this.options = options;
    }
  }

  class FakeManager {
    constructor(options) {
      this.options = options;
      this.loaded = options.loaded;
      this.booted = false;
      this.busyFlag = false;
      this.applyCalls = 0;
      this.reconfigureCalls = 0;
      this.closeCalls = 0;
      this.shutdownCalls = 0;
      this.applyFailure = null;
      this.session = {
        phase: 'idle',
        turnPromise: null,
        starts: [],
        accepted: true,
        startDelayMs: 0,
        rejectStart: false,
        snapshot() {
          return { phase: this.phase, status: CODES.STATUS_IDLE };
        },
        startTurn(text, images) {
          this.starts.push({ text, images });
          if (this.rejectStart) {
            return Promise.reject(new Error('submit rejected'));
          }
          const finish = () => {
            if (this.accepted) {
              options.onRunAccepted({
                sessionId: 'session-1',
                text,
                hadImages: images.length > 0,
              });
            }
          };
          if (this.startDelayMs > 0) {
            return new Promise((resolve) => {
              setTimeout(() => {
                finish();
                resolve();
              }, this.startDelayMs);
            });
          }
          return Promise.resolve().then(finish);
        },
      };
      managerInstances.push(this);
    }

    boot() {
      this.booted = true;
      this.options.engineCreate(JSON.stringify(this.loaded.config));
    }

    busy() {
      return this.busyFlag;
    }

    list() {
      return { activeId: 'session-1', sessions: [] };
    }

    current() {
      return this.session;
    }

    publishSessions() {}

    updateLoaded(loaded) {
      this.loaded = loaded;
    }

    applyReconfigure() {
      this.applyCalls += 1;
      if (this.applyFailure) {
        return { ok: false, message: this.applyFailure };
      }
      this.options.engineCreate(JSON.stringify(this.loaded.config));
      return { ok: true, applied: true };
    }

    reconfigure() {
      this.reconfigureCalls += 1;
      return { ok: true, applied: !this.busy() };
    }

    closeSession() {
      this.closeCalls += 1;
      return true;
    }

    async shutdown() {
      this.shutdownCalls += 1;
      return true;
    }
  }

  const controller = new RuntimeController({
    userDataDir: root,
    configPath,
    credentials: credentialsState,
    loadConfig,
    createBinding: () => binding,
    SessionManager: FakeManager,
    SessionRegistry: FakeRegistry,
    resolveCoreLibrary: () =>
      coreMissing
        ? { path: null, tried: ['/missing/libmako_core.dylib'] }
        : { path: '/missing-only-for-unit-test/libmako_core.dylib', tried: [] },
    emit: (message) => messages.push(message),
    runtimeSearch: () => runtimeSearch,
    fetchImpl,
  });

  return {
    root,
    configPath,
    controller,
    credentials: credentialsState,
    messages,
    managerInstances,
    engineKeys,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('boot with no credential stays operable and never creates an engine', () => {
  const harness = makeHarness({ key: null });
  try {
    const state = harness.controller.boot();
    assert.equal(state.runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);
    assert.equal(state.phase, 'fatal');
    assert.equal(harness.managerInstances.length, 0);
    assert.equal(harness.engineKeys.length, 0);
    assert.match(state.startupIssue.message, /未找到可用的模型凭证/);
  } finally {
    harness.cleanup();
  }
});

test('an unconfigured private host never rebinds an old legacy credential to a derived endpoint', async () => {
  const root = tempRoot();
  const home = path.join(root, 'home');
  const userDataDir = path.join(root, 'userData');
  const configPath = defaultConfigPath(userDataDir);
  const sharedConfigPath = path.join(home, '.mako', 'mako.config.json');
  fs.mkdirSync(path.dirname(sharedConfigPath), { recursive: true });
  const sharedConfig = JSON.stringify({
    base_url: 'https://old-gateway.example/v1',
    model: 'old-model',
  });
  fs.writeFileSync(sharedConfigPath, sharedConfig);
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`encrypted:${value}`, 'utf8'),
    decryptString: (value) => value.toString('utf8').slice('encrypted:'.length),
  };
  const credentials = createCredentials({ userDataDir, env: {}, safeStorage, platform: 'darwin' });
  assert.equal(credentials.save('old-private-key').saved, true);
  const storeBefore = fs.readFileSync(credentials.storePath);
  const sentKeys = [];
  const fetchCalls = [];
  let bindingCreations = 0;
  class FakeRegistry {}
  class FakeManager {
    constructor(options) {
      this.options = options;
    }

    boot() {
      this.options.engineCreate('{}');
    }

    publishSessions() {}
  }
  const makeController = () => new RuntimeController({
    userDataDir,
    configPath,
    credentials,
    loadConfig: (options) => loadConfig({ ...options, env: {}, homeDir: home }),
    createBinding: () => {
      bindingCreations += 1;
      return {
        engineCreateWithApiKey(_configJson, key) {
          sentKeys.push(key);
          return {};
        },
      };
    },
    SessionManager: FakeManager,
    SessionRegistry: FakeRegistry,
    resolveCoreLibrary: () => ({ path: '/fake/libmako_core.dylib', tried: [] }),
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url, options });
      return new Response(JSON.stringify({ object: 'list', data: [{ id: 'fake' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  try {
    const unconfigured = makeController();
    assert.equal(unconfigured.boot().runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);
    assert.equal(bindingCreations, 0);
    assert.deepEqual(sentKeys, []);
    assert.equal(fs.existsSync(configPath), false);
    assert.equal(fs.readFileSync(sharedConfigPath, 'utf8'), sharedConfig);
    assert.deepEqual(fs.readFileSync(credentials.storePath), storeBefore);
    assert.deepEqual(unconfigured.getModelCredential('legacy-default'), {
      ok: true,
      key: '',
      stored: false,
      envOverride: false,
    });
    assert.equal(unconfigured.deleteModelCredential('legacy-default').ok, false);
    assert.deepEqual(fs.readFileSync(credentials.storePath), storeBefore);
    assert.equal((await unconfigured.fetchModels({ id: 'legacy-default' })).kind, 'missing_key');
    assert.deepEqual(fetchCalls, []);
    assert.equal((await unconfigured.fetchModels({
      id: 'legacy-default',
      apiKey: 'one-shot-key',
    })).ok, true);
    assert.equal(fetchCalls[0].options.headers.Authorization, 'Bearer one-shot-key');
    assert.equal(fetchCalls[0].options.headers.Authorization.includes('old-private-key'), false);

    writeConfig(configPath, {
      base_url: 'https://old-gateway.example/v1',
      model: 'old-model',
    });
    const confirmed = makeController();
    assert.equal(confirmed.boot().runtimeState, RUNTIME_STATES.READY);
    assert.deepEqual(sentKeys, ['old-private-key']);
    assert.deepEqual(fs.readFileSync(credentials.storePath), storeBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('connection mutation IPC results do not expose the loaded desktop config', () => {
  const harness = makeHarness();
  try {
    harness.controller.boot();
    const result = harness.controller.saveModelConnection({
      name: 'Second',
      baseUrl: 'https://second.example/v1',
      model: 'model-2',
      apiKey: 'replacement-secret',
    });
    assert.equal(result.ok, true);
    assert.equal(result.becameCurrent, true);
    assert.equal(Object.hasOwn(result, 'loaded'), false);
    assert.equal(Object.hasOwn(result.connection, 'apiKey'), false);
    assert.equal(JSON.stringify(result).includes('replacement-secret'), false);
    const edited = harness.controller.getModelCredential(result.connection.id);
    assert.equal(edited.ok, true);
    assert.equal(edited.key === 'replacement-secret', true);
  } finally {
    harness.cleanup();
  }
});

test('saved credentials never leave their configured gateway during model refresh', async () => {
  const requests = [];
  const harness = makeHarness({
    fetchImpl: async (url, options) => {
      requests.push({ url, authorization: options.headers.Authorization });
      return { ok: false, status: 404 };
    },
  });
  try {
    harness.controller.boot();
    const current = harness.controller.getModelConnections().connections[0];
    const rejected = await harness.controller.fetchModels({
      id: current.id,
      baseUrl: 'https://untrusted.example',
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.kind, 'missing_key');
    assert.equal(requests.length, 0);

    const unknown = await harness.controller.fetchModels({
      baseUrl: current.baseUrl,
      credentialRef: 'connection:not-configured',
    });
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /未知网关凭据来源/);
    assert.equal(requests.length, 0);

    await harness.controller.fetchModels({
      id: current.id,
      baseUrl: 'https://untrusted.example',
      apiKey: 'explicit-draft-key',
    });
    await harness.controller.fetchModels({
      baseUrl: current.baseUrl,
      credentialRef: current.credentialRef,
    });
    assert.deepEqual(requests, [
      {
        url: 'https://untrusted.example/v1/models',
        authorization: 'Bearer explicit-draft-key',
      },
      {
        url: 'http://127.0.0.1:1/v1/models',
        authorization: `Bearer ${TEST_KEY}`,
      },
    ]);
  } finally {
    harness.cleanup();
  }
});

test('saving the missing connection credential starts the runtime immediately', () => {
  const harness = makeHarness({ key: null });
  try {
    assert.equal(harness.controller.boot().runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);
    const current = harness.controller.getModelConnections().connections[0];
    const result = harness.controller.saveModelConnection({
      id: current.id,
      name: current.name,
      baseUrl: current.baseUrl,
      model: current.model,
      reasoningEffortSupport: current.reasoningEffortSupport,
      apiKey: 'new-runtime-secret',
    });

    assert.equal(result.ok, true);
    assert.equal(result.savedKey, true);
    assert.equal(result.applied, true);
    assert.equal(harness.controller.state().runtimeState, RUNTIME_STATES.READY);
    assert.equal(harness.managerInstances.length, 1);
    assert.deepEqual(harness.engineKeys, ['new-runtime-secret']);
    assert.equal(JSON.stringify(result).includes('new-runtime-secret'), false);
  } finally {
    harness.cleanup();
  }
});

test('credential partial failure updates config state but keeps runtime blocked', () => {
  const credentials = memoryCredentials({
    key: null,
    source: 'missing',
    saveResult: { ok: false, message: '系统安全凭证存储不可用' },
  });
  const harness = makeHarness({ credentials });
  try {
    assert.equal(harness.controller.boot().runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);
    const result = harness.controller.saveModelConnection({
      name: 'Saved Metadata',
      baseUrl: 'https://metadata.example/v1',
      model: 'metadata-model',
      apiKey: 'not-persisted',
    });

    assert.equal(result.ok, false);
    assert.equal(result.configSaved, true);
    assert.equal(result.savedKey, false);
    assert.equal(result.applied, false);
    assert.equal(harness.controller.state().runtimeState, RUNTIME_STATES.NEEDS_CREDENTIAL);
    assert.equal(harness.managerInstances.length, 0);
    assert.equal(harness.controller.getModelConnections().currentId, result.connection.id);
    assert.equal(JSON.stringify(result).includes('not-persisted'), false);
  } finally {
    harness.cleanup();
  }
});

test('a runtime-fatal boot does not block saving model access', () => {
  const harness = makeHarness({ coreMissing: true });
  try {
    const state = harness.controller.boot();
    assert.equal(state.runtimeState, RUNTIME_STATES.RUNTIME_FATAL);
    assert.equal(harness.managerInstances.length, 0);

    const saved = harness.controller.saveModelAccess({
      baseUrl: 'http://127.0.0.1:3456/v1',
      model: 'saved-model',
      key: '  runtime-test-secret-key  ',
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.savedKey, true);
    assert.equal(saved.applied, false);
    assert.equal(harness.controller.runtimeStale, true);
    assert.equal(harness.controller.getLoadedConfig().config.model, 'saved-model');

    const onDisk = JSON.parse(fs.readFileSync(harness.configPath, 'utf8'));
    assert.equal(onDisk.base_url, 'http://127.0.0.1:3456/v1');
    assert.equal(onDisk.model, 'saved-model');
    assert.equal(JSON.stringify(onDisk).includes(TEST_KEY), false);
  } finally {
    harness.cleanup();
  }
});

test('save only marks the runtime stale; the next submit applies it', () => {
  const harness = makeHarness();
  try {
    harness.controller.boot();
    const manager = harness.managerInstances[0];
    const createdBeforeSave = harness.engineKeys.length;

    const saved = harness.controller.saveModelAccess({
      baseUrl: 'http://127.0.0.1:5678/v1',
      model: 'next-model',
      key: '',
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.savedKey, false);
    assert.equal(harness.controller.runtimeStale, true);
    assert.equal(manager.applyCalls, 0);
    assert.equal(harness.engineKeys.length, createdBeforeSave);

    const submitted = harness.controller.ensureRuntimeForSubmit();
    assert.deepEqual(submitted, { ok: true, action: 'ready' });
    assert.equal(manager.applyCalls, 1);
    assert.equal(manager.loaded.config.model, 'next-model');
    assert.equal(harness.controller.runtimeStale, false);
  } finally {
    harness.cleanup();
  }
});

test('retry and submit never hot-switch while a turn is busy', () => {
  const harness = makeHarness();
  try {
    harness.controller.boot();
    const manager = harness.managerInstances[0];
    manager.busyFlag = true;
    harness.controller.runtimeStale = true;

    const retried = harness.controller.retryModelAccess();
    assert.deepEqual(
      { ok: retried.ok, action: retried.action },
      { ok: false, action: 'requires-cancel' },
    );
    assert.equal(manager.applyCalls, 0);

    const submitted = harness.controller.ensureRuntimeForSubmit();
    assert.deepEqual(submitted, { ok: true, action: 'ready' });
    assert.equal(manager.applyCalls, 0);
    assert.equal(harness.controller.runtimeStale, true);
  } finally {
    harness.cleanup();
  }
});

test('retry replays only the latest goal accepted by core, dropping images', async () => {
  const harness = makeHarness();
  try {
    harness.controller.boot();
    const manager = harness.managerInstances[0];
    harness.controller.acceptRun({
      sessionId: 'session-1',
      text: 'look at the screenshot',
      hadImages: true,
    });
    harness.controller.acceptRun({
      sessionId: 'session-1',
      text: 'latest accepted goal',
      hadImages: true,
    });

    const result = await harness.controller.retryModelAccess();
    assert.equal(result.ok, true);
    assert.equal(result.action, 'submitted');
    assert.equal(result.imagesDropped, true);
    assert.deepEqual(manager.session.starts, [{ text: 'latest accepted goal', images: [] }]);
  } finally {
    harness.cleanup();
  }
});

test('retry waits for core acceptance and reports a rejected submit without recording it', async () => {
  const harness = makeHarness();
  try {
    harness.controller.boot();
    const manager = harness.managerInstances[0];
    harness.controller.acceptRun({ sessionId: 'session-1', text: 'old goal', hadImages: false });
    manager.session.startDelayMs = 20;

    const result = await harness.controller.retryModelAccess();
    assert.equal(result.ok, true);
    assert.equal(result.action, 'submitted');
    assert.equal(harness.controller.recentGoals.get('session-1').text, 'old goal');
    assert.deepEqual(manager.session.starts, [{ text: 'old goal', images: [] }]);

    manager.session.rejectStart = true;
    const rejected = await harness.controller.retryModelAccess();
    assert.equal(rejected.ok, false);
    assert.equal(rejected.action, 'rejected');
    assert.equal(harness.controller.recentGoals.get('session-1').text, 'old goal');
  } finally {
    harness.cleanup();
  }
});

test('an accepted event is the only thing that advances the recent goal', async () => {
  const accepted = [];
  const engine = { status: CODES.STATUS_IDLE };
  let doneDelivered = false;
  const binding = {
    engineCreate: () => engine,
    taskStatus: () => engine.status,
    submit() {
      engine.status = CODES.STATUS_DONE;
      return { id: 1 };
    },
    continueTask: () => {
      throw new Error('unexpected continue');
    },
    pollEvent() {
      if (doneDelivered) {
        return { code: CODES.POLL_CLOSED };
      }
      doneDelivered = true;
      return {
        code: CODES.POLL_OK,
        bytes: Buffer.from(
          JSON.stringify({ run_id: 'run-1', seq: 1, event: { type: 'done', answer: 'ok', turns: 1 } }),
        ),
      };
    },
    nextRun: () => null,
    queueSnapshot: () => [],
    runDestroy() {},
    engineDestroy() {},
  };
  const session = new Session({
    binding,
    configJson: '{}',
    pollIntervalMs: 1,
    onRunAccepted: (info) => accepted.push(info),
  });
  session.open();
  await session.startTurn('accepted goal');
  assert.deepEqual(accepted, [{ text: 'accepted goal', hadImages: false, options: {} }]);
});

test('a config-fatal boot exposes paths but refuses to overwrite the broken file', () => {
  const broken = '{ broken json';
  const harness = makeHarness({ configText: broken });
  try {
    const state = harness.controller.boot();
    assert.equal(state.runtimeState, RUNTIME_STATES.CONFIG_FATAL);
    const panel = harness.controller.getModelAccess();
    assert.equal(panel.readOnly, true);
    assert.equal(panel.configPath, harness.configPath);

    const saved = harness.controller.saveModelAccess({
      baseUrl: 'http://127.0.0.1:9999/v1',
      model: 'must-not-save',
    });
    assert.equal(saved.ok, false);
    assert.equal(fs.readFileSync(harness.configPath, 'utf8'), broken);
    assert.equal(harness.credentials.saves.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('retry can recover from config-fatal after the file is repaired', () => {
  const harness = makeHarness({ configText: '{ broken json' });
  try {
    harness.controller.boot();
    writeConfig(harness.configPath, baseConfig(harness.root));
    const result = harness.controller.retryModelAccess();
    assert.equal(result.ok, true);
    assert.equal(result.action, 'restarted');
    assert.equal(harness.controller.runtimeState, RUNTIME_STATES.READY);
    assert.equal(harness.managerInstances.length, 1);
  } finally {
    harness.cleanup();
  }
});

test('model failures after ready become runtime-fatal while cancellation and tool failures do not', () => {
  const harness = makeHarness();
  try {
    harness.controller.boot();
    harness.controller.publish({
      type: 'event',
      envelope: {
        event: {
          type: 'error',
          reason: 'cancelled',
          message: `cancelled with ${TEST_KEY}`,
        },
      },
    });
    assert.equal(harness.controller.runtimeState, RUNTIME_STATES.READY);

    harness.controller.publish({
      type: 'event',
      envelope: {
        event: {
          type: 'error',
          reason: 'tool_failed',
          message: 'tool failed',
        },
      },
    });
    assert.equal(harness.controller.runtimeState, RUNTIME_STATES.READY);

    harness.controller.publish({
      type: 'event',
      envelope: {
        event: {
          type: 'error',
          reason: 'auth_failed',
          message: `provider rejected ${TEST_KEY}`,
          retryable: false,
        },
      },
    });
    assert.equal(harness.controller.runtimeState, RUNTIME_STATES.RUNTIME_FATAL);
    assert.equal(harness.controller.startupIssue.kind, 'auth_failed');
    const emitted = harness.messages.filter((message) => message.type === 'event');
    assert.equal(JSON.stringify(emitted).includes(TEST_KEY), false);
    assert.match(JSON.stringify(emitted), /\[REDACTED\]/);
  } finally {
    harness.cleanup();
  }
});

test('capability changes use the same loaded config and manager path', () => {
  const root = tempRoot();
  const configPath = path.join(root, 'mako.config.json');
  writeConfig(
    configPath,
    baseConfig(root, {
      mcp_servers: [{ name: 'git', command: 'npx', args: ['-y', 'git'] }],
    }),
  );

  const messages = [];
  const managers = [];
  class Manager {
    constructor(options) {
      this.options = options;
      this.loaded = options.loaded;
      this.updated = [];
      this.reconfigureCalls = 0;
      managers.push(this);
    }
    boot() {}
    busy() {
      return false;
    }
    list() {
      return { activeId: 'session-1', sessions: [] };
    }
    current() {
      return { snapshot: () => ({ phase: 'idle' }) };
    }
    publishSessions() {}
    updateLoaded(loaded) {
      this.loaded = loaded;
      this.updated.push(loaded);
    }
    reconfigure() {
      this.reconfigureCalls += 1;
      return { ok: true, applied: true };
    }
    closeSession() {
      return true;
    }
    async shutdown() {
      return true;
    }
  }
  const controller = new RuntimeController({
    userDataDir: root,
    configPath,
    credentials: memoryCredentials(),
    loadConfig,
    createBinding: () => ({ engineCreate: () => ({}) }),
    SessionManager: Manager,
    SessionRegistry: class {},
    resolveCoreLibrary: () => ({ path: '/tmp/libmako_core.dylib', tried: [] }),
    emit: (message) => messages.push(message),
    runtimeSearch: () => ({ resourcesPath: null }),
  });

  try {
    controller.boot();
    const result = controller.setCapabilityEnabled({ kind: 'mcp', name: 'git' }, false);
    assert.equal(result.ok, true);
    assert.equal(result.applied, true);
    assert.equal(managers[0].reconfigureCalls, 1);
    assert.equal(managers[0].updated.length, 1);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.mcp_servers[0].enabled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shutdown delegates to the manager once and clears the runtime reference', async () => {
  const harness = makeHarness();
  try {
    harness.controller.boot();
    const manager = harness.managerInstances[0];
    assert.equal(await harness.controller.shutdown({ timeoutMs: 1 }), true);
    assert.equal(manager.shutdownCalls, 1);
    assert.equal(harness.controller.getManager(), null);
  } finally {
    harness.cleanup();
  }
});
