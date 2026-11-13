'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const {
  deleteModelConnection,
  listModelConnections,
  saveModelConnection,
  setCurrentModelConnection,
} = require('../src/model-connections');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-connections-'));
  const configPath = path.join(root, 'mako.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    base_url: 'https://legacy.example/v1',
    model: 'legacy-model',
    unknown: { keep: true },
  }));
  const keys = new Map();
  const credentials = {
    describe(ref) {
      return {
        source: keys.has(ref) ? 'secure-store' : 'missing',
        label: keys.has(ref) ? '已安全保存' : '未配置',
        backend: { available: true, name: 'darwin' },
      };
    },
    save(key, ref) {
      keys.set(ref, key);
      return { ok: true, saved: true };
    },
    remove(ref) {
      return { ok: true, deleted: keys.delete(ref) };
    },
  };
  const reload = () => loadConfig({ userDataDir: root, configPath, env: {} });
  return { root, configPath, credentials, reload, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('legacy config becomes a stable default connection and CRUD preserves unknown fields', () => {
  const item = fixture();
  try {
    let loaded = item.reload();
    assert.equal(loaded.config.model_connections[0].id, 'legacy-default');
    assert.equal(loaded.config.current_model_connection_id, 'legacy-default');

    const saved = saveModelConnection({
      loaded,
      configPath: item.configPath,
      payload: {
        name: 'Second',
        baseUrl: 'https://second.example/v1/',
        model: 'model-2',
        reasoningEffortSupport: 'supported',
        apiKey: 'secret-2',
      },
      credentials: item.credentials,
      reload: item.reload,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.savedKey, true);
    loaded = saved.loaded;
    assert.equal(loaded.config.model_connections.length, 2);
    const second = loaded.config.model_connections.find((connection) => connection.name === 'Second');
    assert.equal(loaded.config.current_model_connection_id, second.id);
    assert.equal(saved.becameCurrent, true);
    assert.equal(second.base_url, 'https://second.example/v1');
    assert.equal(second.reasoning_effort_support, 'supported');
    assert.deepEqual(JSON.parse(fs.readFileSync(item.configPath, 'utf8')).unknown, { keep: true });

    const current = setCurrentModelConnection({
      loaded,
      configPath: item.configPath,
      id: second.id,
      reload: item.reload,
    });
    assert.equal(current.loaded.config.current_model_connection_id, second.id);
    assert.equal(listModelConnections(current.loaded, item.credentials).connections.length, 2);
  } finally {
    item.cleanup();
  }
});

test('delete protects current, last, and session-referenced connections', () => {
  const item = fixture();
  try {
    const first = item.reload();
    const saved = saveModelConnection({
      loaded: first,
      configPath: item.configPath,
      payload: { name: 'Second', baseUrl: 'https://second.example/v1', model: 'm2' },
      credentials: item.credentials,
      reload: item.reload,
    });
    const second = saved.loaded.config.model_connections.find((connection) => connection.name === 'Second');
    assert.equal(deleteModelConnection({
      loaded: saved.loaded,
      configPath: item.configPath,
      id: second.id,
      usageCount: 1,
      credentials: item.credentials,
      reload: item.reload,
    }).ok, false);
    const restoredCurrent = setCurrentModelConnection({
      loaded: saved.loaded,
      configPath: item.configPath,
      id: first.config.model_connections[0].id,
      reload: item.reload,
    });
    const removed = deleteModelConnection({
      loaded: restoredCurrent.loaded,
      configPath: item.configPath,
      id: second.id,
      usageCount: 0,
      credentials: item.credentials,
      reload: item.reload,
    });
    assert.equal(removed.ok, true);
    assert.equal(removed.loaded.config.model_connections.length, 1);
  } finally {
    item.cleanup();
  }
});

test('credential failure reports a partial save instead of claiming success', () => {
  const item = fixture();
  try {
    const result = saveModelConnection({
      loaded: item.reload(),
      configPath: item.configPath,
      payload: {
        name: 'Needs Key',
        baseUrl: 'https://key.example/v1',
        model: 'model-key',
        apiKey: 'must-not-be-accepted',
      },
      credentials: {
        ...item.credentials,
        save: () => ({
          ok: false,
          source: 'secure-store-unavailable',
          message: '系统安全凭证存储不可用',
        }),
      },
      reload: item.reload,
    });

    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.equal(result.configSaved, true);
    assert.equal(result.savedKey, false);
    assert.match(result.message, /API Key 未保存/);
    assert.equal(result.loaded.config.current_model_connection_id, result.connection.id);
    assert.equal(JSON.stringify(result.loaded.config).includes('must-not-be-accepted'), false);
  } finally {
    item.cleanup();
  }
});
