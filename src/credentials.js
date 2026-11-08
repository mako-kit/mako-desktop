'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeJsonAtomic } = require('./json-file');
const { LEGACY_CONNECTION_ID } = require('./config');

const AUTH_RELATIVE_PATH = path.join('.mako', 'auth.json');
const STORE_FILE = 'credentials.enc.json';
const STORE_VERSION = 1;
const SECURE_LINUX_BACKENDS = new Set([
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
]);

function defaultAuthPath(homeDir = os.homedir()) {
  return path.join(homeDir, AUTH_RELATIVE_PATH);
}

function defaultStorePath(userDataDir) {
  if (!userDataDir) throw new Error('userDataDir is required for credential storage');
  return path.join(userDataDir, STORE_FILE);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readStore(storePath) {
  const stored = readJson(storePath);
  if (stored === null) return { version: STORE_VERSION, credentials: {} };
  if (
    !stored || typeof stored !== 'object' || Array.isArray(stored) ||
    stored.version !== STORE_VERSION || !stored.credentials ||
    typeof stored.credentials !== 'object' || Array.isArray(stored.credentials)
  ) {
    throw new Error('invalid encrypted credential store');
  }
  return stored;
}

function readLegacyKey(authPath) {
  const stored = readJson(authPath);
  if (stored === null) return null;
  if (
    !stored || typeof stored !== 'object' || Array.isArray(stored) ||
    typeof stored.api_key !== 'string' || stored.api_key.trim() === ''
  ) {
    throw new Error('invalid legacy auth file');
  }
  return stored.api_key.trim();
}

function createCredentials({
  userDataDir,
  storePath = userDataDir ? defaultStorePath(userDataDir) : null,
  authPath = defaultAuthPath(),
  env = process.env,
  safeStorage = null,
  platform = process.platform,
  defaultRef = `connection:${LEGACY_CONNECTION_ID}`,
} = {}) {
  if (!storePath) throw new Error('credential storePath is required');

  function backend() {
    if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') {
      return { available: false, name: 'unavailable' };
    }
    try {
      if (safeStorage.isEncryptionAvailable() !== true) {
        return { available: false, name: 'unavailable' };
      }
    } catch (_error) {
      return { available: false, name: 'unavailable' };
    }
    if (platform !== 'linux') return { available: true, name: platform };
    let name = 'unknown';
    try {
      name = safeStorage.getSelectedStorageBackend();
    } catch (_error) {}
    return { available: SECURE_LINUX_BACKENDS.has(name), name };
  }

  function envKey() {
    return typeof env.MAKO_API_KEY === 'string' ? env.MAKO_API_KEY.trim() : '';
  }

  function writeStore(store) {
    writeJsonAtomic(storePath, store, { mode: 0o600, fsync: true });
  }

  function saveEncrypted(credentialRef, key) {
    const status = backend();
    if (!status.available) {
      return { ok: false, source: 'secure-store-unavailable', message: '系统安全凭证存储不可用' };
    }
    const encrypted = safeStorage.encryptString(key);
    const store = readStore(storePath);
    const next = {
      ...store,
      credentials: {
        ...store.credentials,
        [credentialRef]: {
          scheme: 'electron-safe-storage-v1',
          ciphertext: encrypted.toString('base64'),
        },
      },
    };
    writeStore(next);
    const verified = safeStorage.decryptString(
      Buffer.from(next.credentials[credentialRef].ciphertext, 'base64'),
    );
    if (verified !== key) throw new Error('credential verification failed');
    return { ok: true, saved: true };
  }

  function migrateLegacy(credentialRef) {
    if (credentialRef !== defaultRef || !fs.existsSync(authPath)) return null;
    if (!backend().available) return { ok: false, source: 'legacy-plaintext-detected' };
    try {
      const key = readLegacyKey(authPath);
      if (!key) return null;
      const saved = saveEncrypted(credentialRef, key);
      if (!saved.ok) return saved;
      fs.unlinkSync(authPath);
      return { ok: true };
    } catch (_error) {
      return { ok: false, source: 'legacy-plaintext-detected' };
    }
  }

  function resolve(credentialRef = defaultRef) {
    const external = envKey();
    if (external) return { key: external, source: 'env' };
    const migration = migrateLegacy(credentialRef);
    if (migration && !migration.ok) return { key: null, source: migration.source };
    if (!backend().available) return { key: null, source: 'secure-store-unavailable' };
    let store;
    try {
      store = readStore(storePath);
    } catch (_error) {
      return { key: null, source: 'unreadable' };
    }
    const entry = store.credentials[credentialRef];
    if (!entry) return { key: null, source: 'missing' };
    if (
      entry.scheme !== 'electron-safe-storage-v1' ||
      typeof entry.ciphertext !== 'string' || entry.ciphertext === ''
    ) {
      return { key: null, source: 'unreadable' };
    }
    try {
      const key = safeStorage.decryptString(Buffer.from(entry.ciphertext, 'base64')).trim();
      return key ? { key, source: 'secure-store' } : { key: null, source: 'unreadable' };
    } catch (_error) {
      return { key: null, source: 'unreadable' };
    }
  }

  function describe(credentialRef = defaultRef) {
    const resolved = resolve(credentialRef);
    const labels = {
      env: '来自环境变量 MAKO_API_KEY',
      'secure-store': '已安全保存',
      'secure-store-unavailable': '系统安全凭证存储不可用',
      'legacy-plaintext-detected': '发现旧明文凭证，等待安全迁移',
      unreadable: '安全凭证无法读取，请重新保存',
      missing: '未配置',
    };
    return {
      source: resolved.source,
      envPreferred: resolved.source === 'env',
      label: labels[resolved.source] || '未配置',
      masked: null,
      backend: backend(),
    };
  }

  function save(key, credentialRef = defaultRef) {
    const value = typeof key === 'string' ? key.trim() : '';
    if (!value) return { ok: false, message: '密钥不能为空' };
    if (envKey()) return { ok: true, saved: false, skipped: 'env-preferred' };
    try {
      return saveEncrypted(credentialRef, value);
    } catch (_error) {
      return { ok: false, message: '保存安全凭证失败' };
    }
  }

  function remove(credentialRef = defaultRef) {
    if (envKey()) return { ok: false, message: '环境变量覆盖期间不能删除已保存凭证' };
    try {
      const store = readStore(storePath);
      if (!Object.hasOwn(store.credentials, credentialRef)) return { ok: true, deleted: false };
      const entries = { ...store.credentials };
      delete entries[credentialRef];
      writeStore({ ...store, credentials: entries });
      return { ok: true, deleted: true };
    } catch (_error) {
      return { ok: false, message: '删除安全凭证失败' };
    }
  }

  return Object.freeze({ authPath, storePath, backend, resolve, describe, save, remove });
}

module.exports = {
  AUTH_RELATIVE_PATH,
  STORE_FILE,
  createCredentials,
  defaultAuthPath,
  defaultStorePath,
};
