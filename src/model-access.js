'use strict';

const {
  normalizeBaseUrl,
  normalizeModel,
  updateModelConfig,
} = require('./config');
const { testModelConnection } = require('./model-connection');
const { redact, truncate } = require('./redaction');

function safeError(value) {
  return truncate(redact(value), 512);
}

function describeModelAccess({
  loaded,
  configPath,
  authPath,
  credentials,
  configError = '',
}) {
  const status = credentials.describe();
  if (!loaded) {
    return {
      ok: true,
      readOnly: true,
      configPath,
      authPath,
      baseUrl: '',
      model: '',
      envPreferred: status.envPreferred,
      keyStatus: {
        source: status.source,
        label: status.label,
        masked: status.masked,
      },
      configError: safeError(configError || '配置文件不可读'),
    };
  }
  return {
    ok: true,
    readOnly: false,
    configPath: loaded.configPath || configPath,
    authPath,
    baseUrl: loaded.config.base_url,
    model: loaded.config.model,
    envPreferred: status.envPreferred,
    keyStatus: {
      source: status.source,
      label: status.label,
      masked: status.masked,
    },
  };
}

function validateFields({ baseUrl, model } = {}) {
  let normalizedBaseUrl;
  try {
    normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  } catch (err) {
    return { ok: false, field: 'baseUrl', message: err.message };
  }
  let normalizedModel;
  try {
    normalizedModel = normalizeModel(model);
  } catch (err) {
    return { ok: false, field: 'model', message: err.message };
  }
  return { ok: true, baseUrl: normalizedBaseUrl, model: normalizedModel };
}

function saveModelAccess({
  loaded,
  configPath,
  baseUrl,
  model,
  key = '',
  credentials,
  reload,
  updateConfig = updateModelConfig,
}) {
  if (!loaded) {
    return {
      ok: false,
      savedKey: false,
      skippedEnv: false,
      applied: false,
      message: '配置文件不可读，请先修复后再保存',
    };
  }
  const validated = validateFields({ baseUrl, model });
  if (!validated.ok) {
    return {
      ok: false,
      savedKey: false,
      skippedEnv: false,
      applied: false,
      field: validated.field,
      message: validated.message,
    };
  }

  const file = configPath || loaded.configPath;
  try {
    updateConfig(file, {
      baseUrl: validated.baseUrl,
      model: validated.model,
    });
  } catch (err) {
    return {
      ok: false,
      savedKey: false,
      skippedEnv: false,
      applied: false,
      message: `保存配置失败：${safeError(err.message)}`,
    };
  }

  let nextLoaded;
  try {
    nextLoaded = reload();
  } catch (err) {
    return {
      ok: false,
      savedKey: false,
      skippedEnv: false,
      applied: false,
      message: `配置已写入，但重新读取失败：${safeError(err.message)}`,
    };
  }

  const trimmedKey = typeof key === 'string' ? key.trim() : '';
  if (!trimmedKey) {
    return {
      ok: true,
      savedKey: false,
      skippedEnv: false,
      applied: false,
      config: nextLoaded.config,
      configPath: nextLoaded.configPath || file,
      message: '配置已保存，将在重试或下次发送时生效',
    };
  }

  const credentialResult = credentials.save(trimmedKey);
  if (!credentialResult.ok) {
    return {
      ok: true,
      savedKey: false,
      skippedEnv: false,
      applied: false,
      config: nextLoaded.config,
      configPath: nextLoaded.configPath || file,
      warning: `配置已保存，但密钥未保存：${safeError(credentialResult.message)}`,
      message: '配置已保存，但密钥未保存',
    };
  }
  if (credentialResult.skipped === 'env-preferred') {
    return {
      ok: true,
      savedKey: false,
      skippedEnv: true,
      applied: false,
      config: nextLoaded.config,
      configPath: nextLoaded.configPath || file,
      message: '配置已保存；当前使用环境变量密钥',
    };
  }
  if (credentials.describe().source === 'env') {
    return {
      ok: true,
      savedKey: true,
      skippedEnv: false,
      applied: false,
      config: nextLoaded.config,
      configPath: nextLoaded.configPath || file,
      warning: '密钥已安全保存；当前运行仍使用环境变量 MAKO_API_KEY',
      message: '配置和密钥已保存；当前使用环境变量密钥',
    };
  }
  return {
    ok: true,
    savedKey: true,
    skippedEnv: false,
    applied: false,
    config: nextLoaded.config,
    configPath: nextLoaded.configPath || file,
    message: '已保存，将在重试或下次发送时生效',
  };
}

function testModelAccess({
  credentials,
  baseUrl,
  model,
  key = '',
  fetchImpl,
  timeoutMs,
}) {
  const validated = validateFields({ baseUrl, model });
  if (!validated.ok) {
    return {
      ok: false,
      status: null,
      kind: 'internal',
      message: validated.message,
      durationMs: 0,
    };
  }
  const explicitKey = typeof key === 'string' ? key.trim() : '';
  const resolved = explicitKey ? { key: explicitKey } : credentials.resolve();
  return testModelConnection({
    baseUrl: validated.baseUrl,
    model: validated.model,
    apiKey: resolved.key,
    fetchImpl,
    timeoutMs,
  });
}

module.exports = {
  describeModelAccess,
  saveModelAccess,
  testModelAccess,
  validateFields,
};
