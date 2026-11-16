'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  API_KEY_PLACEHOLDER,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  defaultConfigPath,
  loadConfig,
  toCoreConfig,
  updateModelConfig,
} = require('../src/config');

function makeHome(prefix = 'mako-config-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const userDataDir = path.join(root, 'userData');
  const configPath = path.join(userDataDir, 'mako.config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  return {
    root,
    home,
    userDataDir,
    configPath,
    write(value) {
      const raw = typeof value === 'string' ? value : JSON.stringify(value);
      fs.writeFileSync(configPath, raw);
    },
  };
}

test('uses built-in defaults when the config file is absent', () => {
  const fixture = makeHome();
  try {
    const loaded = loadConfig({
      userDataDir: fixture.userDataDir,
      env: { MAKO_API_KEY: 'must-not-be-read-by-config' },
      homeDir: fixture.home,
    });

    assert.deepEqual(Object.keys(loaded).sort(), ['config', 'configPath']);
    assert.equal(Object.hasOwn(loaded, 'apiKey'), false);
    assert.equal(loaded.config.base_url, DEFAULT_BASE_URL);
    assert.equal(loaded.config.model, DEFAULT_MODEL);
    assert.equal(loaded.config.taskdir, path.join(fixture.userDataDir, 'task'));
    assert.equal(loaded.config.workspace, path.join(fixture.userDataDir, 'workspace'));
    assert.equal(Object.hasOwn(loaded.config, 'api_key'), false);
    assert.equal(Object.hasOwn(loaded.config, 'workspace_root'), false);
    assert.equal(JSON.stringify(loaded).includes('must-not-be-read-by-config'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('the default config is app-private and never falls back to shared or sibling hosts', () => {
  const fixture = makeHome('mako-private-config-');
  const sharedPath = path.join(fixture.home, '.mako', 'mako.config.json');
  const makerPath = path.join(
    fixture.home,
    'Library',
    'Preferences',
    'Cavo',
    'Cavo Studio',
    'mako.config.json',
  );
  const shared = JSON.stringify({ base_url: 'https://shared.invalid/v1', model: 'shared' });
  const maker = JSON.stringify({ base_url: 'https://maker.invalid/v1', model: 'maker' });
  fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
  fs.mkdirSync(path.dirname(makerPath), { recursive: true });
  fs.writeFileSync(sharedPath, shared);
  fs.writeFileSync(makerPath, maker);
  try {
    const expectedPath = path.join(fixture.userDataDir, 'mako.config.json');
    assert.equal(defaultConfigPath(fixture.userDataDir), expectedPath);
    const missing = loadConfig({
      userDataDir: fixture.userDataDir,
      env: {},
      homeDir: fixture.home,
    });
    assert.equal(missing.configPath, expectedPath);
    assert.equal(missing.config.base_url, DEFAULT_BASE_URL);
    assert.equal(missing.config.model, DEFAULT_MODEL);
    assert.equal(missing.config.credential_binding_confirmed, false);
    assert.equal(fs.existsSync(expectedPath), false);
    assert.equal(fs.readFileSync(sharedPath, 'utf8'), shared);
    assert.equal(fs.readFileSync(makerPath, 'utf8'), maker);

    fixture.write({ base_url: 'https://desktop.example/v1', model: 'desktop' });
    const privateConfig = loadConfig({
      userDataDir: fixture.userDataDir,
      env: {},
      homeDir: fixture.home,
    });
    assert.equal(privateConfig.config.base_url, 'https://desktop.example/v1');
    assert.equal(privateConfig.config.model, 'desktop');
    assert.equal(privateConfig.config.credential_binding_confirmed, true);
    assert.equal(fs.readFileSync(sharedPath, 'utf8'), shared);
    assert.equal(fs.readFileSync(makerPath, 'utf8'), maker);

    fixture.write({ base_url: '${UNSET_ENDPOINT}', model: 'placeholder-only' });
    const unresolved = loadConfig({
      userDataDir: fixture.userDataDir,
      env: {},
      homeDir: fixture.home,
    });
    assert.equal(unresolved.config.base_url, DEFAULT_BASE_URL);
    assert.equal(unresolved.config.credential_binding_confirmed, false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('accepts the fixed api_key placeholder without treating it as a credential source', () => {
  const fixture = makeHome();
  fixture.write({
    api_key: API_KEY_PLACEHOLDER,
    base_url: 'https://config.example/v1',
  });
  try {
    const loaded = loadConfig({
      userDataDir: fixture.userDataDir,
      env: {},
      homeDir: fixture.home,
    });
    assert.equal(loaded.config.base_url, 'https://config.example/v1');
    assert.equal(JSON.stringify(loaded.config).includes('api_key'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('rejects plaintext keys, other placeholders, empty values and non-strings without echoing them', () => {
  const secret = 'sk-plaintext-must-not-leak';
  const invalid = [secret, '${MISSING_KEY}', '', 42];
  for (const apiKey of invalid) {
    const fixture = makeHome();
    fixture.write({ api_key: apiKey });
    try {
      assert.throws(
        () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
        (err) => {
          assert.match(err.message, /api_key/);
          assert.match(err.message, /MAKO_API_KEY/);
          assert.equal(err.message.includes(secret), false);
          return true;
        },
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test('environment overrides defaults without reintroducing workspace_root or the key', () => {
  const env = {
    MAKO_API_KEY: 'must-not-leak',
    MAKO_TASKDIR: '/tmp/mako-task',
    MAKO_WORKSPACE: '/tmp/mako-workspace',
    MAKO_WORKSPACE_ROOT: '/tmp/must-not-be-used',
    MAKO_BASE_URL: 'http://127.0.0.1:1234/v1',
    MAKO_MODEL: 'fake',
  };
  const fixture = makeHome();
  try {
    const loaded = loadConfig({ userDataDir: fixture.userDataDir, env, homeDir: fixture.home });
    const coreConfig = toCoreConfig(loaded.config);

    assert.equal(loaded.config.taskdir, path.resolve('/tmp/mako-task'));
    assert.equal(loaded.config.workspace, path.resolve('/tmp/mako-workspace'));
    assert.equal(loaded.config.model, 'fake');
    assert.equal(loaded.config.base_url, 'http://127.0.0.1:1234/v1');
    assert.equal(Object.hasOwn(coreConfig, 'workspace_root'), false);
    assert.equal(JSON.stringify(coreConfig).includes('must-not-leak'), false);
    assert.equal(JSON.stringify(coreConfig).includes('must-not-be-used'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('reads config values, expands placeholders and tilde, and config wins over env', () => {
  const fixture = makeHome();
  fixture.write({
    base_url: '${BASE_ENDPOINT}',
    model: 'config-model',
    taskdir: '~/.mako/task',
    workspace: '${WORKSPACE_PATH}',
  });
  const env = {
    BASE_ENDPOINT: 'https://config.example/v1',
    WORKSPACE_PATH: '/tmp/config-workspace',
    MAKO_BASE_URL: 'https://env.example/v1',
    MAKO_MODEL: 'env-model',
    MAKO_TASKDIR: '/tmp/env-task',
    MAKO_WORKSPACE: '/tmp/env-workspace',
  };

  try {
    const loaded = loadConfig({ userDataDir: fixture.userDataDir, env, homeDir: fixture.home });
    assert.equal(loaded.config.base_url, 'https://config.example/v1');
    assert.equal(loaded.config.model, 'config-model');
    assert.equal(loaded.config.taskdir, path.join(fixture.home, '.mako', 'task'));
    assert.equal(loaded.config.workspace, path.resolve('/tmp/config-workspace'));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('falls back field by field when the config file omits a value', () => {
  const fixture = makeHome();
  fixture.write({ base_url: 'https://config.example/v1' });
  const env = {
    MAKO_MODEL: 'env-model',
    MAKO_TASKDIR: '/tmp/env-task',
    MAKO_WORKSPACE: '/tmp/env-workspace',
  };

  try {
    const loaded = loadConfig({ userDataDir: fixture.userDataDir, env, homeDir: fixture.home });
    assert.equal(loaded.config.base_url, 'https://config.example/v1');
    assert.equal(loaded.config.model, 'env-model');
    assert.equal(loaded.config.taskdir, path.resolve('/tmp/env-task'));
    assert.equal(loaded.config.workspace, path.resolve('/tmp/env-workspace'));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('rejects malformed config files instead of silently using defaults', () => {
  const fixture = makeHome();
  try {
    fixture.write('{not json');
    assert.throws(
      () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
      /invalid JSON/,
    );
    fixture.write([]);
    assert.throws(
      () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
      /JSON object/,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('loadConfig validates capability fields from the shared config', () => {
  const fixture = makeHome();
  try {
    fixture.write({
      image_support: true,
      approval_mode: 'read-only',
      mcp_servers: [{ name: 'git', command: 'npx', enabled: false }],
      skill_dir: '~/skills/demo',
      host_tools: {
        allowed_origins: ['https://example.com'],
        exec_allowlist: ['git', 'rg'],
      },
    });
    const loaded = loadConfig({
      userDataDir: fixture.userDataDir,
      env: {},
      homeDir: fixture.home,
      configPath: fixture.configPath,
    });
    assert.equal(loaded.config.image_support, true);
    assert.equal(loaded.config.approval_mode, 'read-only');
    assert.equal(loaded.config.mcp_servers[0].enabled, false);
    assert.equal(loaded.config.skill_dir, path.join(fixture.home, 'skills', 'demo'));
    assert.equal(loaded.config.skill_enabled, true);
    assert.deepEqual(loaded.config.host_tools, {
      allowed_origins: ['https://example.com'],
      exec_allowlist: ['git', 'rg'],
    });
    assert.equal(loaded.configPath, fixture.configPath);

    fixture.write({ approval_mode: 'yolo' });
    assert.throws(
      () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
      /approval_mode/,
    );
    fixture.write({ mcp_servers: [{ name: 'x', enabled: 'no' }] });
    assert.throws(
      () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
      /enabled must be a boolean/,
    );
    fixture.write({ host_tools: { allowed_origins: ['http://example.com'] } });
    assert.throws(
      () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
      /exact public HTTPS origin/,
    );
    fixture.write({ host_tools: { exec_allowlist: ['sh -c'] } });
    assert.throws(
      () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
      /program basename/,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('validates and forwards explicit model context profiles to core', () => {
  const fixture = makeHome();
  const defaultProfile = {
    effective_context_tokens: 16_384,
    reserved_output_tokens: 2_048,
    estimator_id: 'gateway-bytes-v1',
    safety_margin_tokens: 256,
  };
  const modelProfile = {
    effective_context_tokens: 32_768,
    reserved_output_tokens: 4_096,
    estimator_id: 'fake-model-v1',
    safety_margin_tokens: 128,
  };
  fixture.write({
    context_profile: defaultProfile,
    model_context_profiles: { fake: modelProfile },
  });
  try {
    const loaded = loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home });
    assert.deepEqual(loaded.config.context_profile, defaultProfile);
    assert.deepEqual(loaded.config.model_context_profiles, { fake: modelProfile });
    const core = toCoreConfig(loaded.config);
    assert.deepEqual(core.context_profile, defaultProfile);
    assert.deepEqual(core.model_context_profiles, { fake: modelProfile });
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('rejects malformed model context profiles before engine creation', () => {
  const invalidProfiles = [
    [{}, /effective_context_tokens/],
    [{
      effective_context_tokens: 8_192,
      reserved_output_tokens: 8_192,
      estimator_id: 'bytes-v1',
      safety_margin_tokens: 0,
    }, /effective_context_tokens > reserved_output_tokens/],
    [{
      effective_context_tokens: 8_192,
      reserved_output_tokens: 1_024,
      estimator_id: ' ',
      safety_margin_tokens: 0,
    }, /estimator_id/],
    [{
      effective_context_tokens: 8_192,
      reserved_output_tokens: 1_024,
      estimator_id: 'bytes-v1',
      safety_margin_tokens: 0,
      guessed_limit: true,
    }, /unknown context_profile field guessed_limit/],
  ];
  for (const [contextProfile, expected] of invalidProfiles) {
    const fixture = makeHome('mako-context-profile-');
    fixture.write({ context_profile: contextProfile });
    try {
      assert.throws(
        () => loadConfig({ userDataDir: fixture.userDataDir, env: {}, homeDir: fixture.home }),
        expected,
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test('updateModelConfig only updates model fields and preserves everything else', () => {
  const fixture = makeHome();
  fixture.write({
    api_key: API_KEY_PLACEHOLDER,
    base_url: 'https://old.example/v1/',
    model: 'old-model',
    workspace: '~/workspace',
    unknown: { keep: true },
    mcp_servers: [{ name: 'git', command: 'npx' }],
  });
  try {
    const next = updateModelConfig(fixture.configPath, {
      baseUrl: 'http://127.0.0.1:4321/v1///',
      model: '  new-model  ',
    });
    assert.equal(next.base_url, 'http://127.0.0.1:4321/v1');
    assert.equal(next.model, 'new-model');
    assert.equal(next.api_key, API_KEY_PLACEHOLDER);
    assert.equal(next.workspace, '~/workspace');
    assert.deepEqual(next.unknown, { keep: true });
    assert.deepEqual(next.mcp_servers, [{ name: 'git', command: 'npx' }]);

    const persisted = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8'));
    assert.deepEqual(persisted, next);
    const leftovers = fs
      .readdirSync(path.dirname(fixture.configPath))
      .filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('updateModelConfig rejects invalid fields without touching the file', () => {
  const fixture = makeHome();
  fixture.write({ base_url: 'https://keep.example/v1', model: 'keep' });
  try {
    const before = fs.readFileSync(fixture.configPath, 'utf8');
    assert.throws(
      () => updateModelConfig(fixture.configPath, { baseUrl: 'ftp://bad', model: 'next' }),
      /http or https/,
    );
    assert.throws(
      () => updateModelConfig(fixture.configPath, { baseUrl: 'https://ok.example', model: '   ' }),
      /model/,
    );
    for (const baseUrl of [
      'https://private-user:private-password@ok.example/v1',
      'https://ok.example/v1?private-query',
      'https://ok.example/v1?',
      'https://ok.example/v1#private-fragment',
      'https://ok.example/v1#',
    ]) {
      assert.throws(
        () => updateModelConfig(fixture.configPath, { baseUrl, model: 'next' }),
        (error) => {
          assert.match(error.message, /must not include/);
          assert.equal(error.message.includes('private-'), false);
          return true;
        },
      );
    }
    assert.equal(fs.readFileSync(fixture.configPath, 'utf8'), before);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('toCoreConfig exposes only the registered desktop host tools', () => {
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
    {
      taskdir: '/sessions/s1/task',
      approvalMode: 'full-access',
      hostToolNames: ['mako__files__read_text', 'mako__process__exec'],
    },
  );
  assert.deepEqual(core, {
    taskdir: '/sessions/s1/task',
    base_url: 'http://x/v1',
    model: 'm',
    reasoning_effort_support: 'unknown',
    builtin_tools: false,
    allowed_tools: ['mako__files__read_text', 'mako__process__exec'],
    approval_mode: 'on-request',
    image_support: true,
  });
  for (const field of [
    'workspace_root',
    'read_paths',
    'write_paths',
    'cred_denylist',
    'shell_allow_network',
    'http_allow_ips',
    'escape_hatch_tools',
    'worker_path',
    'host_sandbox',
  ]) {
    assert.equal(Object.hasOwn(core, field), false, field);
  }
});

test('model profiles can share one same-endpoint credential but never across endpoints', () => {
  const fixture = makeHome();
  fixture.write({
    base_url: 'https://gateway.example',
    model: 'chat-a',
    model_connections_version: 1,
    current_model_connection_id: 'chat-a',
    model_connections: [{
      id: 'chat-a',
      name: 'Chat A',
      base_url: 'https://gateway.example',
      model: 'chat-a',
      credential_ref: 'connection:chat-a',
      kind: 'chat',
      reasoning_effort_support: 'supported',
    }, {
      id: 'image-a',
      name: 'Image A',
      base_url: 'https://gateway.example/',
      model: 'image-a',
      credential_ref: 'connection:chat-a',
      kind: 'image',
      reasoning_effort_support: 'supported',
    }],
  });
  try {
    const loaded = loadConfig({ userDataDir: fixture.root, configPath: fixture.configPath, env: {} });
    assert.equal(loaded.config.model_connections[0].base_url, 'https://gateway.example/v1');
    assert.equal(loaded.config.model_connections[1].credential_ref, 'connection:chat-a');
    assert.equal(loaded.config.model_connections[1].kind, 'image');
    assert.equal(loaded.config.model_connections[1].reasoning_effort_support, 'unsupported');
    assert.equal(
      toCoreConfig(loaded.config, {
        modelSnapshot: {
          baseUrl: 'https://gateway.example/openai',
          model: 'chat-a',
          reasoningEffortSupport: 'unknown',
        },
      }).base_url,
      'https://gateway.example/openai/v1',
    );

    const invalid = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8'));
    invalid.model_connections[1].base_url = 'https://other.example/v1';
    fixture.write(invalid);
    assert.throws(
      () => loadConfig({ userDataDir: fixture.root, configPath: fixture.configPath, env: {} }),
      /cannot share credentials across base URLs/,
    );

    invalid.model_connections[1].base_url = 'https://gateway.example/v1';
    invalid.model_connections[0].credential_ref = 'connection:image-a';
    fixture.write(invalid);
    assert.throws(
      () => loadConfig({ userDataDir: fixture.root, configPath: fixture.configPath, env: {} }),
      /not a credential owner/,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
