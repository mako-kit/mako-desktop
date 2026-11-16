'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCredentials } = require('../src/credentials');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-credentials-'));
  const authPath = path.join(root, 'home', '.mako', 'auth.json');
  const storePath = path.join(root, 'credentials.enc.json');
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value) => Buffer.from('encrypted:' + value, 'utf8'),
    decryptString: (buffer) => buffer.toString('utf8').replace(/^encrypted:/, ''),
  };
  return {
    root,
    authPath,
    storePath,
    safeStorage,
    credentials(options = {}) {
      return createCredentials({
        storePath,
        safeStorage,
        env: {},
        platform: 'darwin',
        ...options,
      });
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('environment wins without reading a broken encrypted store', () => {
  const item = fixture();
  fs.writeFileSync(item.storePath, '{broken');
  try {
    const credentials = item.credentials({ env: { MAKO_API_KEY: 'env-secret' } });
    assert.deepEqual(credentials.resolve(), { key: 'env-secret', source: 'env' });
    assert.equal(credentials.describe().envPreferred, true);
  } finally {
    item.cleanup();
  }
});

test('environment override remains effective while an editable key is saved separately', () => {
  const item = fixture();
  try {
    const credentials = item.credentials({ env: { MAKO_API_KEY: 'environment-key' } });
    const saved = credentials.save('connection-key', 'connection:editable');
    assert.equal(saved.saved, true);
    assert.equal(
      credentials.readStored('connection:editable').key === 'connection-key',
      true,
    );
    assert.equal(credentials.resolve('connection:editable').source, 'env');
    assert.equal(credentials.resolve('connection:editable').key === 'environment-key', true);
    assert.equal(fs.readFileSync(item.storePath, 'utf8').includes('connection-key'), false);
  } finally {
    item.cleanup();
  }
});

test('safeStorage ciphertext is persisted without plaintext and can be replaced', () => {
  const item = fixture();
  try {
    const credentials = item.credentials();
    assert.deepEqual(credentials.save('first-secret'), { ok: true, saved: true });
    assert.deepEqual(credentials.resolve(), { key: 'first-secret', source: 'secure-store' });
    assert.deepEqual(credentials.readStored(), { key: 'first-secret', source: 'secure-store' });
    let raw = fs.readFileSync(item.storePath, 'utf8');
    assert.equal(raw.includes('first-secret'), false);
    assert.equal(fs.statSync(item.storePath).mode & 0o777, 0o600);

    assert.deepEqual(credentials.save('second-secret'), { ok: true, saved: true });
    assert.deepEqual(credentials.resolve(), { key: 'second-secret', source: 'secure-store' });
    raw = fs.readFileSync(item.storePath, 'utf8');
    assert.equal(raw.includes('second-secret'), false);
    assert.equal(credentials.describe().masked, null);
  } finally {
    item.cleanup();
  }
});

test('failed encryption verification preserves the previously stored credential', () => {
  const item = fixture();
  try {
    const credentials = item.credentials();
    assert.equal(credentials.save('first-secret').saved, true);
    const before = fs.readFileSync(item.storePath, 'utf8');
    const broken = item.credentials({
      safeStorage: {
        ...item.safeStorage,
        decryptString: () => 'not-the-encrypted-value',
      },
    });

    const failed = broken.save('second-secret');
    assert.equal(failed.ok, false);
    assert.equal(fs.readFileSync(item.storePath, 'utf8'), before);
    assert.deepEqual(credentials.resolve(), { key: 'first-secret', source: 'secure-store' });
  } finally {
    item.cleanup();
  }
});

test('Linux basic_text and unknown backends fail closed', () => {
  for (const backend of ['basic_text', 'unknown']) {
    const item = fixture();
    try {
      const credentials = item.credentials({
        platform: 'linux',
        safeStorage: {
          ...item.safeStorage,
          getSelectedStorageBackend: () => backend,
        },
      });
      assert.equal(credentials.backend().available, false);
      assert.equal(credentials.resolve().source, 'secure-store-unavailable');
      assert.equal(credentials.save('must-not-persist').ok, false);
      assert.equal(fs.existsSync(item.storePath), false);
    } finally {
      item.cleanup();
    }
  }
});

test('shared plaintext auth is never consumed, migrated, or deleted', () => {
  const item = fixture();
  fs.writeFileSync(item.authPath, JSON.stringify({ api_key: 'legacy-secret' }));
  try {
    const credentials = item.credentials();
    assert.deepEqual(credentials.resolve(), { key: null, source: 'missing' });
    assert.equal(fs.readFileSync(item.authPath, 'utf8'), JSON.stringify({ api_key: 'legacy-secret' }));
    assert.equal(fs.existsSync(item.storePath), false);
  } finally {
    item.cleanup();
  }
});

test('shared plaintext auth stays untouched when secure storage is unavailable', () => {
  const item = fixture();
  fs.writeFileSync(item.authPath, JSON.stringify({ api_key: 'legacy-secret' }));
  try {
    const credentials = item.credentials({
      safeStorage: { isEncryptionAvailable: () => false },
    });
    assert.deepEqual(credentials.resolve(), { key: null, source: 'secure-store-unavailable' });
    assert.equal(fs.existsSync(item.authPath), true);
  } finally {
    item.cleanup();
  }
});

test('stored credentials are isolated by credential reference and removable', () => {
  const item = fixture();
  try {
    const credentials = item.credentials();
    credentials.save('key-a', 'connection:a');
    credentials.save('key-b', 'connection:b');
    assert.equal(credentials.resolve('connection:a').key, 'key-a');
    assert.equal(credentials.resolve('connection:b').key, 'key-b');
    assert.deepEqual(credentials.remove('connection:a'), { ok: true, deleted: true });
    assert.equal(credentials.resolve('connection:a').source, 'missing');
    assert.equal(credentials.resolve('connection:b').key, 'key-b');
  } finally {
    item.cleanup();
  }
});
