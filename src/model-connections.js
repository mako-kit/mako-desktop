'use strict';

const crypto = require('node:crypto');
const { normalizeModelConnection, updateModelConnectionsConfig } = require('./config');

function connectionView(connection, credentials) {
  const credential = credentials.describe(connection.credential_ref);
  return {
    id: connection.id,
    name: connection.name,
    baseUrl: connection.base_url,
    model: connection.model,
    credentialRef: connection.credential_ref,
    reasoningEffortSupport: connection.reasoning_effort_support,
    credentialStatus: {
      source: credential.source,
      label: credential.label,
      backend: credential.backend,
    },
  };
}

function modelSnapshotForConnection(connection, model = connection.model, effort = 'auto') {
  return {
    connectionId: connection.id,
    connectionName: connection.name,
    baseUrl: connection.base_url,
    model,
    credentialRef: connection.credential_ref,
    reasoningEffortSupport: connection.reasoning_effort_support,
    requestedReasoningEffort: effort,
    effectiveReasoningEffort: effort,
    reasoningStatus: effort === 'auto' ? 'omitted' : 'applied',
  };
}

function listModelConnections(loaded, credentials) {
  return {
    ok: true,
    currentId: loaded.config.current_model_connection_id,
    connections: loaded.config.model_connections.map((connection) =>
      connectionView(connection, credentials)),
  };
}

function saveModelConnection({ loaded, configPath, payload, credentials, reload } = {}) {
  const current = loaded.config.model_connections;
  const id = typeof payload.id === 'string' && payload.id.trim()
    ? payload.id.trim()
    : crypto.randomUUID();
  const index = current.findIndex((connection) => connection.id === id);
  if (payload.id && index < 0) return { ok: false, message: '未知模型连接' };
  let connection;
  try {
    connection = normalizeModelConnection({
      id,
      name: payload.name,
      base_url: payload.baseUrl,
      model: payload.model,
      credential_ref: 'connection:' + id,
      reasoning_effort_support: payload.reasoningEffortSupport || 'unknown',
    });
  } catch (error) {
    return { ok: false, message: error.message };
  }
  const duplicate = current.find(
    (item) => item.id !== id &&
      item.name.toLocaleLowerCase() === connection.name.toLocaleLowerCase(),
  );
  if (duplicate) return { ok: false, message: '连接名称已存在' };
  const connections = current.slice();
  if (index < 0) connections.push(connection);
  else connections[index] = connection;
  const isNew = index < 0;
  try {
    updateModelConnectionsConfig(configPath, {
      connections,
      currentId: isNew ? id : loaded.config.current_model_connection_id,
    });
  } catch (error) {
    return { ok: false, message: '保存连接失败：' + error.message };
  }
  const apiKey = typeof payload.apiKey === 'string'
    ? payload.apiKey.trim()
    : '';
  let credentialResult = { ok: true, saved: false };
  if (apiKey) credentialResult = credentials.save(apiKey, connection.credential_ref);
  const next = reload();
  const envOverride = credentials.describe(connection.credential_ref).source === 'env';
  if (credentialResult.ok === false) {
    return {
      ok: false,
      partial: true,
      configSaved: true,
      connection: connectionView(connection, credentials),
      loaded: next,
      currentId: next.config.current_model_connection_id,
      becameCurrent: isNew,
      savedKey: false,
      message: `连接配置已保存，但 API Key 未保存：${credentialResult.message || '安全凭证写入失败'}`,
    };
  }
  return {
    ok: true,
    connection: connectionView(connection, credentials),
    loaded: next,
    currentId: next.config.current_model_connection_id,
    becameCurrent: isNew,
    savedKey: credentialResult.saved === true,
    ...(credentialResult.saved && envOverride
        ? { warning: '密钥已安全保存；当前运行仍使用环境变量 MAKO_API_KEY' }
      : {}),
  };
}

function setCurrentModelConnection({ loaded, configPath, id, reload }) {
  if (!loaded.config.model_connections.some((connection) => connection.id === id)) {
    return { ok: false, message: '未知模型连接' };
  }
  updateModelConnectionsConfig(configPath, {
    connections: loaded.config.model_connections,
    currentId: id,
  });
  return { ok: true, loaded: reload() };
}

function deleteModelConnection({
  loaded,
  configPath,
  id,
  usageCount = 0,
  credentials,
  reload,
}) {
  const connections = loaded.config.model_connections;
  const target = connections.find((connection) => connection.id === id);
  if (!target) return { ok: false, message: '未知模型连接' };
  if (connections.length === 1) return { ok: false, message: '至少保留一条模型连接' };
  if (loaded.config.current_model_connection_id === id) {
    return { ok: false, message: '请先将另一条连接设为当前' };
  }
  if (usageCount > 0) return { ok: false, message: '仍有 ' + usageCount + ' 个会话使用此连接' };
  updateModelConnectionsConfig(configPath, {
    connections: connections.filter((connection) => connection.id !== id),
    currentId: loaded.config.current_model_connection_id,
  });
  const credential = credentials.remove(target.credential_ref);
  return {
    ok: true,
    loaded: reload(),
    ...(credential.ok === false ? { warning: '连接已删除，密文待清理' } : {}),
  };
}

module.exports = {
  connectionView,
  deleteModelConnection,
  listModelConnections,
  modelSnapshotForConnection,
  saveModelConnection,
  setCurrentModelConnection,
};
