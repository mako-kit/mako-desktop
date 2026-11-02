'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCredentials, maskKey } = require('../src/credentials');
const { writeJsonAtomic } = require('../src/json-file');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-credentials-'));
  const authPath = path.join(root, '.mako', 'auth.json');
  return {
    root,
    authPath,
    credentials(env = {}) {
      return createCredentials({ authPath, env });
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('environment wins and prevents reading a broken auth file', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.dirname(f.authPath), { recursive: true });
    fs.writeFileSync(f.authPath, '{broken');
    const credentials = f.credentials({ MAKO_API_KEY: '  sk-env-secret-key  ' });
    assert.deepEqual(credentials.resolve(), { key: 'sk-env-secret-key', source: 'env' });
    const described = credentials.describe();
    assert.equal(described.source, 'env');
    assert.equal(described.envPreferred, true);
    assert.equal(described.label, '来自环境变量 MAKO_API_KEY');
    assert.equal(described.masked, null);
  } finally {
    f.cleanup();
  }
});

test('valid auth is used and only a masked suffix is exposed', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.dirname(f.authPath), { recursive: true });
    fs.writeFileSync(
      f.authPath,
      JSON.stringify({ api_key: 'sk-auth-secret-8rlo' }),
      { mode: 0o600 },
    );
    const credentials = f.credentials({});
    assert.deepEqual(credentials.resolve(), { key: 'sk-auth-secret-8rlo', source: 'auth' });
    const described = credentials.describe();
    assert.equal(described.source, 'auth');
    assert.equal(described.label, '已保存 · sk-***8rlo');
    assert.equal(described.masked, 'sk-***8rlo');
    assert.equal(JSON.stringify(described).includes('sk-auth-secret-8rlo'), false);
  } finally {
    f.cleanup();
  }
});

test('missing, malformed and empty auth files map to missing or unreadable', () => {
  const f = fixture();
  try {
    assert.deepEqual(f.credentials({}).resolve(), { key: null, source: 'missing' });
    assert.equal(f.credentials({}).describe().label, '未配置');

    fs.mkdirSync(path.dirname(f.authPath), { recursive: true });
    for (const content of ['{bad', '{}', '{"api_key":""}', '{"api_key":42}', '[]']) {
      fs.writeFileSync(f.authPath, content);
      assert.deepEqual(f.credentials({}).resolve(), { key: null, source: 'unreadable' });
      assert.equal(f.credentials({}).describe().label, '授权文件无法读取，请重新保存');
    }
  } finally {
    f.cleanup();
  }
});

test('save creates auth with 0600 permissions and can overwrite a broken file', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.dirname(f.authPath), { recursive: true });
    fs.writeFileSync(f.authPath, '{broken');
    const credentials = f.credentials({});
    const result = credentials.save('  sk-saved-1234  ');
    assert.deepEqual(result, { ok: true, saved: true });
    const parsed = JSON.parse(fs.readFileSync(f.authPath, 'utf8'));
    assert.deepEqual(parsed, { api_key: 'sk-saved-1234' });
    assert.equal(fs.statSync(f.authPath).mode & 0o777, 0o600);
    assert.deepEqual(credentials.resolve(), { key: 'sk-saved-1234', source: 'auth' });
    const leftovers = fs.readdirSync(path.dirname(f.authPath)).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    f.cleanup();
  }
});

test('save never writes auth when an environment key is preferred', () => {
  const f = fixture();
  try {
    const credentials = f.credentials({ MAKO_API_KEY: 'sk-env-key' });
    assert.deepEqual(credentials.save('sk-new-key'), {
      ok: true,
      saved: false,
      skipped: 'env-preferred',
    });
    assert.equal(fs.existsSync(f.authPath), false);
  } finally {
    f.cleanup();
  }
});

test('maskKey never echoes a complete key', () => {
  assert.equal(maskKey(''), null);
  assert.equal(maskKey('short'), '***');
  assert.equal(maskKey('sk-1234567890'), 'sk-***7890');
});

test('atomic write failure preserves the old file and cleans the temp file', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.dirname(f.authPath), { recursive: true });
    fs.writeFileSync(f.authPath, '{"api_key":"old"}', { mode: 0o600 });
    const circular = {};
    circular.self = circular;
    assert.throws(() => writeJsonAtomic(f.authPath, circular, { mode: 0o600, fsync: true }));
    assert.equal(fs.readFileSync(f.authPath, 'utf8'), '{"api_key":"old"}');
    const leftovers = fs.readdirSync(path.dirname(f.authPath)).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    f.cleanup();
  }
});
