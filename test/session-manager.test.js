'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionManager } = require('../src/session-manager');
const { SessionRegistry, DEFAULT_SESSION_ID } = require('../src/session-registry');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mako-manager-'));
}

function loadedConfig(root) {
  return {
    config: {
      taskdir: path.join(root, 'legacy-task'),
      workspace: path.join(root, 'workspace'),
      base_url: 'http://127.0.0.1:1/v1',
      model: 'fake',
      reasoning_effort_support: 'supported',
      model_connections: [{
        id: 'primary',
        name: 'Primary',
        base_url: 'http://127.0.0.1:1/v1',
        model: 'fake',
        credential_ref: 'connection:primary',
        reasoning_effort_support: 'supported',
      }, {
        id: 'second',
        name: 'Second',
        base_url: 'http://127.0.0.1:2/v1',
        model: 'other',
        credential_ref: 'connection:second',
        reasoning_effort_support: 'unknown',
      }],
      current_model_connection_id: 'primary',
      image_support: false,
      approval_mode: '',
      mcp_servers: [],
      skill_dir: '',
      skill_enabled: true,
      host_tools: { allowed_origins: [], exec_allowlist: ['git'] },
    },
  };
}

// fake Session：记录收到的 core config，可人为挂起一个回合。
function fakeSessionFactory(opened) {
  return (options) => {
    const session = {
      options,
      config: options.config,
      hostTools: options.hostTools,
      turnPromise: null,
      disposed: false,
      open() {
        opened.push(this);
        return { phase: 'idle', status: 0 };
      },
      snapshot() {
        return { phase: this.turnPromise ? 'running' : 'idle', status: 0 };
      },
      dispose() {
        if (this.turnPromise) {
          return false;
        }
        this.disposed = true;
        return true;
      },
      shutdown() {
        return Promise.resolve(true);
      },
      setRunOptions(options) {
        this.runOptions = options;
      },
    };
    return session;
  };
}

function makeManager(root) {
  const opened = [];
  const posts = [];
  const registry = new SessionRegistry({
    userDataDir: root,
    defaultTaskdir: path.join(root, 'legacy-task'),
    defaultModelSnapshot: {
      connectionId: 'primary',
      connectionName: 'Primary',
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'fake',
      credentialRef: 'connection:primary',
      reasoningEffortSupport: 'supported',
      requestedReasoningEffort: 'auto',
      effectiveReasoningEffort: 'auto',
      reasoningStatus: 'omitted',
    },
  });
  const manager = new SessionManager({
    binding: {},
    loaded: loadedConfig(root),
    registry,
    post: (message) => posts.push(message),
    createSession: fakeSessionFactory(opened),
  });
  return { manager, registry, opened, posts };
}

test('the registry seeds the legacy taskdir as the default session and persists', () => {
  const root = tempDir();
  const registry = new SessionRegistry({ userDataDir: root, defaultTaskdir: '/legacy/task' });
  assert.equal(registry.activeId(), DEFAULT_SESSION_ID);
  assert.equal(registry.get(DEFAULT_SESSION_ID).taskdir, '/legacy/task');

  const created = registry.create('写作');
  assert.equal(created.taskdir, path.join(root, 'sessions', created.id, 'task'));
  registry.setActive(created.id);
  registry.setApprovalMode(created.id, 'full-access');

  const reloaded = new SessionRegistry({ userDataDir: root, defaultTaskdir: '/legacy/task' });
  assert.equal(reloaded.activeId(), created.id);
  assert.equal(reloaded.get(created.id).name, '写作');
  assert.equal(reloaded.get(created.id).approvalMode, 'full-access');
  assert.equal(fs.existsSync(path.join(root, 'sessions.json.tmp')), false);
  assert.throws(() => registry.setApprovalMode(created.id, 'yolo'), /invalid approval mode/);
});

test('the registry persists legacy sessions with their migrated model snapshot', () => {
  const root = tempDir();
  const file = path.join(root, 'sessions.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    activeId: DEFAULT_SESSION_ID,
    sessions: [{
      id: DEFAULT_SESSION_ID,
      name: '默认会话',
      taskdir: '/legacy/task',
      createdAt: new Date(0).toISOString(),
    }],
  }));
  const snapshot = {
    connectionId: 'primary',
    connectionName: 'Primary',
    baseUrl: 'https://api.example/v1',
    model: 'model-a',
    credentialRef: 'connection:primary',
  };
  new SessionRegistry({
    userDataDir: root,
    defaultTaskdir: '/legacy/task',
    defaultModelSnapshot: snapshot,
  });
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.version, 2);
  assert.equal(stored.sessions[0].modelSnapshot.connectionId, 'primary');
});

test('boot opens the active session with the assembled core config', () => {
  const root = tempDir();
  const { manager, opened } = makeManager(root);
  manager.boot();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].config.taskdir, path.join(root, 'legacy-task'));
  assert.equal(opened[0].config.builtin_tools, false);
  assert.deepEqual(opened[0].config.allowed_tools, [
    'mako__files__list',
    'mako__files__read_text',
    'mako__files__write_text',
    'mako__process__exec',
  ]);
  assert.equal('worker_path' in opened[0].config, false);
  assert.equal('workspace_root' in opened[0].config, false);
  assert.equal('host_sandbox' in opened[0].config, false);
  assert.equal('approval_mode' in opened[0].config, false);
  const list = manager.list();
  assert.equal(list.activeId, DEFAULT_SESSION_ID);
  assert.equal(list.sessions[0].phase, 'idle');
});

test('create switches to a new taskdir; only the active session exposes a status', () => {
  const root = tempDir();
  const { manager, opened, posts } = makeManager(root);
  manager.boot();
  const result = manager.create('新任务');
  assert.equal(result.ok, true);
  assert.equal(opened.length, 2);
  assert.equal(opened[0].disposed, true);
  assert.equal(opened[1].config.taskdir, path.join(root, 'sessions', result.id, 'task'));
  assert.ok(posts.some((message) => message.type === 'session-switched'));

  const list = manager.list();
  const inactive = list.sessions.find((entry) => entry.id === DEFAULT_SESSION_ID);
  assert.equal('status' in inactive, false);
  assert.equal('phase' in inactive, false);
});

test('switching is refused while a turn is in flight', () => {
  const root = tempDir();
  const { manager, opened } = makeManager(root);
  manager.boot();
  opened[0].turnPromise = new Promise(() => {});
  const created = manager.create('blocked');
  assert.equal(created.ok, false);
  assert.match(created.message, /仍有回合/);
  assert.equal(opened.length, 1);
});

test('approval mode changes rebuild the engine when idle and wait while running', async () => {
  const root = tempDir();
  const { manager, opened } = makeManager(root);
  manager.boot();

  const idle = manager.setApprovalMode(DEFAULT_SESSION_ID, 'read-only');
  assert.deepEqual(idle, { ok: true, applied: true });
  assert.equal(opened.length, 2);
  assert.equal(opened[1].config.approval_mode, 'read-only');

  let finish;
  opened[1].turnPromise = new Promise((resolve) => {
    finish = resolve;
  });
  const busy = manager.setApprovalMode(DEFAULT_SESSION_ID, 'full-access');
  assert.deepEqual(busy, { ok: true, applied: false });
  assert.equal(manager.list().pendingReconfigure, true);
  assert.equal(opened.length, 2);

  const turn = opened[1].turnPromise;
  opened[1].turnPromise = null;
  finish();
  await turn;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 3);
  assert.equal(opened[2].config.approval_mode, 'on-request');
  const active = manager.list().sessions.find((entry) => entry.active);
  assert.equal(active.approvalMode, 'full-access');
  assert.equal(active.effectiveApprovalMode, 'on-request');
  assert.equal(active.execEnabled, true);
  assert.equal(active.execRequiresConfirmation, true);
  assert.equal(manager.list().pendingReconfigure, false);
});

test('same connection uses pending run options while endpoint changes rebuild the engine', () => {
  const root = tempDir();
  const { manager, opened, registry } = makeManager(root);
  manager.boot();

  const pending = manager.setModelSettings(DEFAULT_SESSION_ID, {
    connectionId: 'primary',
    model: 'fake',
    reasoningEffort: 'high',
  });
  assert.equal(pending.pending, true);
  assert.deepEqual(opened[0].runOptions, {
    model: 'fake',
    reasoning_effort: 'high',
  });
  assert.equal(registry.get(DEFAULT_SESSION_ID).modelSnapshot.model, 'fake');
  assert.equal(registry.get(DEFAULT_SESSION_ID).pendingModelSettings.model, 'fake');

  const rebuilt = manager.setModelSettings(DEFAULT_SESSION_ID, {
    connectionId: 'second',
    model: 'other',
    reasoningEffort: 'auto',
  });
  assert.equal(rebuilt.applied, true);
  assert.equal(opened.length, 2);
  assert.equal(opened[1].config.base_url, 'http://127.0.0.1:2/v1');
  assert.equal(registry.get(DEFAULT_SESSION_ID).modelSnapshot.connectionId, 'second');
});

test('a failed connection rebuild restores the old engine without publishing the candidate', () => {
  const root = tempDir();
  const { manager, opened, registry, posts } = makeManager(root);
  const create = manager.createSession;
  manager.createSession = (options) => {
    const session = create(options);
    if (options.config.base_url === 'http://127.0.0.1:2/v1') {
      session.open = () => { throw new Error('candidate failed'); };
    }
    return session;
  };
  manager.boot();
  const result = manager.setModelSettings(DEFAULT_SESSION_ID, {
    connectionId: 'second',
    model: 'other',
    reasoningEffort: 'auto',
  });
  assert.equal(result.ok, false);
  assert.equal(opened.length, 2);
  assert.equal(opened[1].config.base_url, 'http://127.0.0.1:1/v1');
  assert.equal(registry.get(DEFAULT_SESSION_ID).modelSnapshot.connectionId, 'primary');
  for (const post of posts.filter((message) => message.type === 'sessions')) {
    assert.equal(post.sessions[0].modelSnapshot.connectionId, 'primary');
  }
});

test('sessions created after changing current inherit the new default connection', () => {
  const root = tempDir();
  const { manager, registry } = makeManager(root);
  manager.boot();
  const loaded = loadedConfig(root);
  loaded.config.current_model_connection_id = 'second';
  manager.updateLoaded(loaded);
  const result = manager.create('new default');
  assert.equal(result.ok, true);
  assert.equal(registry.get(result.id).modelSnapshot.connectionId, 'second');
});

test('non-chat profiles never enter chat run options', () => {
  const root = tempDir();
  const loaded = loadedConfig(root);
  loaded.config.model_connections.push({
    id: 'image',
    name: 'Image',
    base_url: 'http://127.0.0.1:1/v1',
    model: 'image-model',
    credential_ref: 'connection:primary',
    kind: 'image',
    reasoning_effort_support: 'unsupported',
  });
  const { manager } = makeManager(root);
  manager.loaded = loaded;
  manager.boot();
  const result = manager.setModelSettings(DEFAULT_SESSION_ID, {
    connectionId: 'image',
    model: 'image-model',
    reasoningEffort: 'auto',
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /不能作为聊天模型/);
});
