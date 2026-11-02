'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  loadConfig,
  requireApiKey,
  toCoreConfig,
} = require('../src/config');

function makeHome(prefix = 'mako-config-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.mako'), { recursive: true });
  return {
    root,
    home,
    write(value) {
      const raw = typeof value === 'string' ? value : JSON.stringify(value);
      fs.writeFileSync(path.join(home, '.mako', 'mako.config.json'), raw);
    },
  };
}

test('uses built-in defaults when the config file is absent', () => {
  const home = makeHome();
  try {
    const loaded = loadConfig({
      userDataDir: '/tmp/user-data',
      env: { MAKO_API_KEY: 'personal-key' },
      homeDir: home.home,
    });

    assert.equal(loaded.apiKey, 'personal-key');
    assert.equal(loaded.config.base_url, DEFAULT_BASE_URL);
    assert.equal(loaded.config.model, DEFAULT_MODEL);
    assert.equal(loaded.config.taskdir, path.resolve('/tmp/user-data/task'));
    assert.equal(loaded.config.workspace, path.resolve('/tmp/user-data/workspace'));
    assert.equal(Object.hasOwn(loaded.config, 'api_key'), false);
    assert.equal(Object.hasOwn(loaded.config, 'workspace_root'), false);
  } finally {
    fs.rmSync(home.root, { recursive: true, force: true });
  }
});

test('environment overrides defaults without reintroducing workspace_root', () => {
  const env = {
    MAKO_API_KEY: 'must-not-leak',
    MAKO_TASKDIR: '/tmp/mako-task',
    MAKO_WORKSPACE: '/tmp/mako-workspace',
    MAKO_WORKSPACE_ROOT: '/tmp/must-not-be-used',
    MAKO_BASE_URL: 'http://127.0.0.1:1234/v1',
    MAKO_MODEL: 'fake',
  };
  const home = makeHome();
  try {
    const loaded = loadConfig({ userDataDir: '/tmp/user-data', env, homeDir: home.home });
    const coreConfig = toCoreConfig(loaded.config);

    assert.equal(loaded.config.taskdir, path.resolve('/tmp/mako-task'));
    assert.equal(loaded.config.workspace, path.resolve('/tmp/mako-workspace'));
    assert.equal(loaded.config.model, 'fake');
    assert.equal(loaded.config.base_url, 'http://127.0.0.1:1234/v1');
    assert.equal(coreConfig.workspace_root, loaded.config.workspace);
    assert.equal(JSON.stringify(coreConfig).includes('must-not-leak'), false);
    assert.equal(JSON.stringify(coreConfig).includes('must-not-be-used'), false);
  } finally {
    fs.rmSync(home.root, { recursive: true, force: true });
  }
});

test('reads config values, expands placeholders and tilde, and wins over env', () => {
  const home = makeHome();
  home.write({
    base_url: '${BASE_ENDPOINT}',
    model: 'config-model',
    taskdir: '~/.mako/task',
    workspace: '${WORKSPACE_PATH}',
  });
  const env = {
    MAKO_API_KEY: 'env-key',
    BASE_ENDPOINT: 'https://config.example/v1',
    WORKSPACE_PATH: '/tmp/config-workspace',
    MAKO_BASE_URL: 'https://env.example/v1',
    MAKO_MODEL: 'env-model',
    MAKO_TASKDIR: '/tmp/env-task',
    MAKO_WORKSPACE: '/tmp/env-workspace',
  };

  try {
    const loaded = loadConfig({ userDataDir: '/tmp/user-data', env, homeDir: home.home });
    assert.equal(loaded.apiKey, 'env-key');
    assert.equal(loaded.config.base_url, 'https://config.example/v1');
    assert.equal(loaded.config.model, 'config-model');
    assert.equal(loaded.config.taskdir, path.join(home.home, '.mako', 'task'));
    assert.equal(loaded.config.workspace, path.resolve('/tmp/config-workspace'));
  } finally {
    fs.rmSync(home.root, { recursive: true, force: true });
  }
});

test('falls back field by field when the config file omits a value', () => {
  const home = makeHome();
  home.write({ base_url: 'https://config.example/v1' });
  const env = {
    MAKO_API_KEY: 'env-key',
    MAKO_MODEL: 'env-model',
    MAKO_TASKDIR: '/tmp/env-task',
    MAKO_WORKSPACE: '/tmp/env-workspace',
  };

  try {
    const loaded = loadConfig({ userDataDir: '/tmp/user-data', env, homeDir: home.home });
    assert.equal(loaded.config.base_url, 'https://config.example/v1');
    assert.equal(loaded.config.model, 'env-model');
    assert.equal(loaded.config.taskdir, path.resolve('/tmp/env-task'));
    assert.equal(loaded.config.workspace, path.resolve('/tmp/env-workspace'));
  } finally {
    fs.rmSync(home.root, { recursive: true, force: true });
  }
});

test('rejects api_key in the config file instead of accepting a secret source', () => {
  const home = makeHome();
  home.write({ api_key: '${MISSING_KEY}' });
  try {
    assert.throws(
      () =>
        loadConfig({
          userDataDir: '/tmp/user-data',
          env: { MAKO_API_KEY: 'fallback-key' },
          homeDir: home.home,
        }),
      /MAKO_API_KEY/,
    );
  } finally {
    fs.rmSync(home.root, { recursive: true, force: true });
  }
});

test('rejects plaintext API keys without echoing the secret', () => {
  const secret = 'sk-plaintext-must-not-leak';
  const home = makeHome();
  home.write({ api_key: secret });
  try {
    assert.throws(
      () => loadConfig({ userDataDir: '/tmp/user-data', env: {}, homeDir: home.home }),
      (err) => {
        assert.match(err.message, /MAKO_API_KEY/);
        assert.equal(err.message.includes(secret), false);
        return true;
      },
    );
  } finally {
    fs.rmSync(home.root, { recursive: true, force: true });
  }
});

test('rejects malformed config files instead of silently using defaults', () => {
  const home = makeHome();
  home.write('{not json');
  try {
    assert.throws(
      () =>
        loadConfig({
          userDataDir: '/tmp/user-data',
          env: { MAKO_API_KEY: 'present' },
          homeDir: home.home,
        }),
      /invalid JSON/,
    );
    home.write([]);
    assert.throws(
      () =>
        loadConfig({
          userDataDir: '/tmp/user-data',
          env: { MAKO_API_KEY: 'present' },
          homeDir: home.home,
        }),
      /JSON object/,
    );
  } finally {
    fs.rmSync(home.root, { recursive: true, force: true });
  }
});

test('requires a non-empty resolved API key', () => {
  assert.throws(() => requireApiKey(''), /API key/);
  assert.throws(() => requireApiKey('   '), /API key/);
  assert.doesNotThrow(() => requireApiKey('present'));
});

test('toCoreConfig assembles session overrides and strips shell-only switches', () => {
  const core = toCoreConfig(
    {
      taskdir: '/legacy',
      workspace: '/ws',
      base_url: 'http://x/v1',
      model: 'm',
      image_support: true,
      approval_mode: 'on-request',
      mcp_servers: [
        { name: 'git', command: 'npx', args: ['-y', 'git'], env: ['GITHUB_TOKEN'], enabled: true },
        { name: 'off', command: 'npx', enabled: false },
        { name: 'plain', command: 'node' },
      ],
      skill_dir: '/skills/a',
      skill_enabled: false,
    },
    { taskdir: '/sessions/s1/task', approvalMode: 'full-access', workerPath: '/w/mako-worker' },
  );
  assert.deepEqual(core, {
    taskdir: '/sessions/s1/task',
    workspace_root: '/ws',
    base_url: 'http://x/v1',
    model: 'm',
    approval_mode: 'full-access',
    image_support: true,
    worker_path: '/w/mako-worker',
    mcp_servers: [
      { name: 'git', command: 'npx', args: ['-y', 'git'], env: ['GITHUB_TOKEN'] },
      { name: 'plain', command: 'node' },
    ],
  });
});

test('loadConfig validates capability fields from the shared config', () => {
  const { root, home } = makeHome();
  try {
    const configPath = path.join(home, '.mako', 'mako.config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        image_support: true,
        approval_mode: 'read-only',
        mcp_servers: [{ name: 'git', command: 'npx', enabled: false }],
        skill_dir: '~/skills/demo',
      }),
    );
    const loaded = loadConfig({ userDataDir: path.join(root, 'ud'), env: {}, homeDir: home, configPath });
    assert.equal(loaded.config.image_support, true);
    assert.equal(loaded.config.approval_mode, 'read-only');
    assert.equal(loaded.config.mcp_servers[0].enabled, false);
    assert.equal(loaded.config.skill_dir, path.join(home, 'skills', 'demo'));
    assert.equal(loaded.config.skill_enabled, true);
    assert.equal(loaded.configPath, configPath);

    fs.writeFileSync(configPath, JSON.stringify({ approval_mode: 'yolo' }));
    assert.throws(
      () => loadConfig({ userDataDir: path.join(root, 'ud'), env: {}, homeDir: home, configPath }),
      /approval_mode/,
    );
    fs.writeFileSync(configPath, JSON.stringify({ mcp_servers: [{ name: 'x', enabled: 'no' }] }));
    assert.throws(
      () => loadConfig({ userDataDir: path.join(root, 'ud'), env: {}, homeDir: home, configPath }),
      /enabled must be a boolean/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
