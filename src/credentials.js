'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeJsonAtomic } = require('./json-file');

const AUTH_RELATIVE_PATH = path.join('.mako', 'auth.json');

function defaultAuthPath(homeDir = os.homedir()) {
  return path.join(homeDir, AUTH_RELATIVE_PATH);
}

function maskKey(key) {
  const value = typeof key === 'string' ? key.trim() : '';
  if (!value) {
    return null;
  }
  if (value.length <= 8) {
    return '***';
  }
  const prefix = value.startsWith('sk-') ? 'sk-' : value.slice(0, 2);
  return `${prefix}***${value.slice(-4)}`;
}

function readAuth(authPath) {
  let raw;
  try {
    raw = fs.readFileSync(authPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { source: 'missing', key: null };
    }
    return { source: 'unreadable', key: null };
  }

  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof parsed.api_key !== 'string' ||
      parsed.api_key.trim() === ''
    ) {
      return { source: 'unreadable', key: null };
    }
    return { source: 'auth', key: parsed.api_key.trim() };
  } catch (_err) {
    return { source: 'unreadable', key: null };
  }
}

function createCredentials({ authPath = defaultAuthPath(), env = process.env } = {}) {
  function resolve() {
    const envKey = typeof env.MAKO_API_KEY === 'string' ? env.MAKO_API_KEY.trim() : '';
    if (envKey) {
      return { key: envKey, source: 'env' };
    }
    const auth = readAuth(authPath);
    return { key: auth.key, source: auth.source };
  }

  function describe() {
    const resolved = resolve();
    if (resolved.source === 'env') {
      return {
        source: 'env',
        envPreferred: true,
        label: '来自环境变量 MAKO_API_KEY',
        masked: null,
      };
    }
    if (resolved.source === 'auth') {
      return {
        source: 'auth',
        envPreferred: false,
        label: `已保存 · ${maskKey(resolved.key)}`,
        masked: maskKey(resolved.key),
      };
    }
    if (resolved.source === 'unreadable') {
      return {
        source: 'unreadable',
        envPreferred: false,
        label: '授权文件无法读取，请重新保存',
        masked: null,
      };
    }
    return {
      source: 'missing',
      envPreferred: false,
      label: '未配置',
      masked: null,
    };
  }

  function save(key) {
    const value = typeof key === 'string' ? key.trim() : '';
    if (!value) {
      return { ok: false, message: '密钥不能为空' };
    }
    const envKey = typeof env.MAKO_API_KEY === 'string' ? env.MAKO_API_KEY.trim() : '';
    if (envKey) {
      return { ok: true, saved: false, skipped: 'env-preferred' };
    }
    try {
      writeJsonAtomic(authPath, { api_key: value }, { mode: 0o600, fsync: true });
      return { ok: true, saved: true };
    } catch (err) {
      return { ok: false, message: `保存授权文件失败：${err.message}` };
    }
  }

  return Object.freeze({
    authPath,
    resolve,
    describe,
    save,
  });
}

module.exports = {
  AUTH_RELATIVE_PATH,
  createCredentials,
  defaultAuthPath,
  maskKey,
};
