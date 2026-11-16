'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  describeModelAccess,
  saveModelAccess,
  testModelAccess,
  validateFields,
} = require('../src/model-access');

function credentials(overrides = {}) {
  const calls = [];
  return {
    calls,
    resolve() {
      return { key: 'sk-auth-key', source: 'auth' };
    },
    describe() {
      return {
        source: 'auth',
        envPreferred: false,
        label: '已保存 · sk-***1234',
        masked: 'sk-***1234',
      };
    },
    save(key) {
      calls.push(key);
      return { ok: true, saved: true };
    },
    ...overrides,
  };
}

function loaded() {
  return {
    configPath: '/Users/u/Library/Application Support/mako-desktop/mako.config.json',
    config: {
      base_url: 'http://127.0.0.1:1234/v1',
      model: 'fake',
    },
  };
}

test('describes an editable or read-only panel without returning a key', () => {
  const editable = describeModelAccess({
    loaded: loaded(),
    authPath: '/Users/u/Library/Application Support/mako-desktop/credentials.enc.json',
    credentials: credentials(),
  });
  assert.equal(editable.readOnly, false);
  assert.equal(editable.baseUrl, 'http://127.0.0.1:1234/v1');
  assert.equal(editable.model, 'fake');
  assert.equal(editable.configPath, '/Users/u/Library/Application Support/mako-desktop/mako.config.json');
  assert.equal(editable.authPath, '/Users/u/Library/Application Support/mako-desktop/credentials.enc.json');
  assert.equal(JSON.stringify(editable).includes('sk-auth-key'), false);

  const readOnly = describeModelAccess({
    loaded: null,
    configPath: '/Users/u/Library/Application Support/mako-desktop/mako.config.json',
    authPath: '/Users/u/Library/Application Support/mako-desktop/credentials.enc.json',
    credentials: credentials(),
    configError: 'invalid JSON',
  });
  assert.equal(readOnly.readOnly, true);
  assert.equal(readOnly.baseUrl, '');
  assert.equal(readOnly.model, '');
  assert.equal(readOnly.configError, 'invalid JSON');
  assert.equal(readOnly.configPath, '/Users/u/Library/Application Support/mako-desktop/mako.config.json');
  assert.equal(readOnly.authPath, '/Users/u/Library/Application Support/mako-desktop/credentials.enc.json');
});

test('validates and normalizes base_url and model fields', () => {
  assert.deepEqual(
    validateFields({ baseUrl: '  http://127.0.0.1:1234/v1///  ', model: '  fake  ' }),
    { ok: true, baseUrl: 'http://127.0.0.1:1234/v1', model: 'fake' },
  );
  assert.equal(validateFields({ baseUrl: '', model: 'fake' }).field, 'baseUrl');
  assert.equal(validateFields({ baseUrl: 'ftp://x', model: 'fake' }).field, 'baseUrl');
  assert.equal(validateFields({ baseUrl: 'https://x', model: '' }).field, 'model');
});

test('config failure prevents auth from being written', () => {
  const creds = credentials();
  let updated = false;
  const result = saveModelAccess({
    loaded: loaded(),
    configPath: '/config.json',
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'fake',
    key: 'sk-new',
    credentials: creds,
    updateConfig() {
      updated = true;
      throw new Error('disk full');
    },
    reload: () => loaded(),
  });
  assert.equal(updated, true);
  assert.equal(result.ok, false);
  assert.deepEqual(creds.calls, []);
  assert.match(result.message, /保存配置失败/);
});

test('writes config before auth and reports auth failure without losing config', () => {
  const calls = [];
  const result = saveModelAccess({
    loaded: loaded(),
    configPath: '/config.json',
    baseUrl: 'http://127.0.0.1:9999/v1/',
    model: ' next ',
    key: ' sk-new-secret ',
    credentials: credentials({
      save(key) {
        calls.push(['save', key]);
        return { ok: false, message: 'permission denied' };
      },
    }),
    updateConfig(file, fields) {
      calls.push(['config', file, fields]);
    },
    reload() {
      calls.push(['reload']);
      return {
        configPath: '/config.json',
        config: { base_url: 'http://127.0.0.1:9999/v1', model: 'next' },
      };
    },
  });

  assert.deepEqual(calls, [
    ['config', '/config.json', { baseUrl: 'http://127.0.0.1:9999/v1', model: 'next' }],
    ['reload'],
    ['save', 'sk-new-secret'],
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.savedKey, false);
  assert.equal(result.applied, false);
  assert.equal(result.config.model, 'next');
  assert.match(result.warning, /密钥未保存/);
  assert.equal(JSON.stringify(result).includes('sk-new-secret'), false);
});

test('empty key preserves auth and environment key skips auth writes', () => {
  const creds = credentials();
  const empty = saveModelAccess({
    loaded: loaded(),
    configPath: '/config.json',
    baseUrl: 'https://example.test/v1',
    model: 'next',
    key: '   ',
    credentials: creds,
    updateConfig() {},
    reload: () => loaded(),
  });
  assert.equal(empty.ok, true);
  assert.equal(empty.savedKey, false);
  assert.equal(empty.applied, false);
  assert.deepEqual(creds.calls, []);

  const envCreds = credentials({
    save(key) {
      envCreds.calls.push(key);
      return { ok: true, saved: false, skipped: 'env-preferred' };
    },
  });
  const env = saveModelAccess({
    loaded: loaded(),
    configPath: '/config.json',
    baseUrl: 'https://example.test/v1',
    model: 'next',
    key: 'sk-input',
    credentials: envCreds,
    updateConfig() {},
    reload: () => loaded(),
  });
  assert.equal(env.ok, true);
  assert.equal(env.savedKey, false);
  assert.equal(env.skippedEnv, true);
  assert.match(env.message, /环境变量/);
});

test('config-fatal rejects save and never calls auth or config writers', () => {
  const creds = credentials();
  let wrote = false;
  const result = saveModelAccess({
    loaded: null,
    configPath: '/config.json',
    baseUrl: 'https://example.test/v1',
    model: 'next',
    key: 'sk-input',
    credentials: creds,
    updateConfig() {
      wrote = true;
    },
    reload: () => loaded(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.applied, false);
  assert.equal(wrote, false);
  assert.deepEqual(creds.calls, []);
  assert.match(result.message, /配置文件不可读/);
});

test('connection test prefers the one-shot key over stored credentials', async () => {
  let capturedKey;
  const result = await testModelAccess({
    credentials: credentials({
      resolve() {
        throw new Error('must not resolve stored credentials');
      },
    }),
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'fake',
    key: 'sk-one-shot',
    fetchImpl: async (_url, options) => {
      capturedKey = options.headers.Authorization;
      return { status: 200, body: null, text: async () => '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(capturedKey, 'Bearer sk-one-shot');
});

test('connection test falls back to env/auth resolution', async () => {
  let capturedKey;
  const result = await testModelAccess({
    credentials: credentials(),
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'fake',
    fetchImpl: async (_url, options) => {
      capturedKey = options.headers.Authorization;
      return { status: 200, body: null, text: async () => '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(capturedKey, 'Bearer sk-auth-key');
});
