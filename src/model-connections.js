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
    kind: connection.kind,
    imageInput: connection.image_input,
    toolSupport: connection.tool_support,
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
    kind: connection.kind,
    imageInput: connection.image_input,
    toolSupport: connection.tool_support,
    reasoningEffortSupport: connection.reasoning_effort_support,
    requestedReasoningEffort: effort,
    effectiveReasoningEffort: effort,
    reasoningStatus: effort === 'auto' ? 'omitted' : 'applied',
  };
}

function listModelConnections(loaded, credentials) {
  const bindingConfirmed = loaded.config.credential_binding_confirmed !== false;
  const viewCredentials = bindingConfirmed
    ? credentials
    : {
        describe() {
          return {
            source: 'missing',
            label: '请保存连接以确认凭证绑定',
            backend: credentials.backend?.(),
          };
        },
      };
  return {
    ok: true,
    currentId: loaded.config.current_model_connection_id,
    connections: loaded.config.model_connections.map((connection) =>
      connectionView(connection, viewCredentials)),
  };
}

function saveModelConnection({ loaded, configPath, payload, credentials, reload } = {}) {
  const current = loaded.config.model_connections;
  const id = typeof payload.id === 'string' && payload.id.trim()
    ? payload.id.trim()
    : crypto.randomUUID();
  const index = current.findIndex((connection) => connection.id === id);
  if (payload.id && index < 0) return { ok: false, message: '未知模型连接' };
  const existing = index >= 0 ? current[index] : null;
  const credentialRef = typeof payload.credentialRef === 'string' && payload.credentialRef.trim()
    ? payload.credentialRef.trim()
    : existing?.credential_ref || `connection:${id}`;
  let connection;
  try {
    connection = normalizeModelConnection({
      id,
      name: payload.name,
      base_url: payload.baseUrl,
      model: payload.model,
      credential_ref: credentialRef,
      kind: payload.kind || existing?.kind || 'chat',
      image_input: payload.imageInput === undefined
        ? existing?.image_input === true
        : payload.imageInput === true,
      tool_support: payload.toolSupport === undefined
        ? existing?.tool_support === true
        : payload.toolSupport === true,
      reasoning_effort_support:
        payload.reasoningEffortSupport || existing?.reasoning_effort_support || 'unknown',
    });
  } catch (error) {
    return { ok: false, message: error.message };
  }
  const duplicate = current.find(
    (item) => item.id !== id &&
      item.name.toLocaleLowerCase() === connection.name.toLocaleLowerCase(),
  );
  if (duplicate) return { ok: false, message: '连接名称已存在' };
  const credentialDependents = existing
    ? current.filter(
        (item) => item.id !== id && item.credential_ref === `connection:${existing.id}`,
      )
    : [];
  if (
    existing &&
    existing.credential_ref === `connection:${existing.id}` &&
    connection.credential_ref !== existing.credential_ref &&
    credentialDependents.length > 0
  ) {
    return { ok: false, message: '此 profile 是共享凭据来源，请先更换其它 profile 的凭据来源' };
  }
  const connections = current.slice();
  if (index < 0) connections.push(connection);
  else {
    connections[index] = connection;
    if (existing.credential_ref === `connection:${existing.id}`) {
      for (let offset = 0; offset < connections.length; offset += 1) {
        if (offset !== index && connections[offset].credential_ref === existing.credential_ref) {
          connections[offset] = { ...connections[offset], base_url: connection.base_url };
        }
      }
    }
  }
  const isNew = index < 0;
  const becomesCurrent = isNew && connection.kind === 'chat';
  try {
    updateModelConnectionsConfig(configPath, {
      connections,
      currentId: becomesCurrent ? id : loaded.config.current_model_connection_id,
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
      becameCurrent: becomesCurrent,
      savedKey: false,
      message: `连接配置已保存，但 API Key 未保存：${credentialResult.message || '安全凭证写入失败'}`,
    };
  }
  return {
    ok: true,
    connection: connectionView(connection, credentials),
    loaded: next,
    currentId: next.config.current_model_connection_id,
    becameCurrent: becomesCurrent,
    savedKey: credentialResult.saved === true,
    ...(credentialResult.saved && envOverride
        ? { warning: '密钥已安全保存；当前运行仍使用环境变量 MAKO_API_KEY' }
      : {}),
  };
}

function setCurrentModelConnection({ loaded, configPath, id, reload }) {
  const connection = loaded.config.model_connections.find((item) => item.id === id);
  if (!connection) {
    return { ok: false, message: '未知模型连接' };
  }
  if (connection.kind !== 'chat') return { ok: false, message: '只有对话模型可设为新会话默认' };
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
  const shared = connections.filter(
    (connection) => connection.id !== id && connection.credential_ref === target.credential_ref,
  );
  if (target.credential_ref === `connection:${target.id}` && shared.length > 0) {
    return { ok: false, message: '此 profile 是共享凭据来源，请先更换其它 profile 的凭据来源' };
  }
  updateModelConnectionsConfig(configPath, {
    connections: connections.filter((connection) => connection.id !== id),
    currentId: loaded.config.current_model_connection_id,
  });
  const credential = shared.length === 0
    ? credentials.remove(target.credential_ref)
    : { ok: true, deleted: false };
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
