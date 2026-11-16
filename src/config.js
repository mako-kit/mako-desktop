'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { gatewayBaseUrl, normalizeBaseUrl } = require('./provider-endpoints.mjs');
const { writeJsonAtomic } = require('./json-file');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const LEGACY_CONNECTION_ID = 'legacy-default';
const MODEL_CONNECTIONS_VERSION = 1;
const REASONING_SUPPORT = Object.freeze(['unknown', 'supported', 'unsupported']);
const MODEL_KINDS = Object.freeze(['chat', 'image', '3d']);
const CONFIG_FILE = 'mako.config.json';
const API_KEY_PLACEHOLDER = '${MAKO_API_KEY}';
const ANY_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const APPROVAL_MODES = Object.freeze(['read-only', 'on-request', 'full-access']);

function defaultConfigPath(userDataDir) {
  if (!userDataDir) {
    throw new Error('userDataDir is required for the default config path');
  }
  return path.join(userDataDir, CONFIG_FILE);
}

function readConfigFile(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {};
    }
    throw new Error(`failed to read config ${configPath}: ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid JSON in ${configPath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`config ${configPath} must contain a JSON object`);
  }
  return parsed;
}

function stringField(config, field) {
  const value = config[field];
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'string') {
    throw new Error(`config field ${field} must be a string`);
  }
  return value;
}

function expandEnv(value, env) {
  return value.replace(ANY_PLACEHOLDER, (_match, name) => env[name] ?? '');
}

function expandHome(value, homeDir) {
  if (value === '~') {
    return homeDir;
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homeDir, value.slice(2));
  }
  return value;
}

function resolvePath(value, homeDir) {
  return path.resolve(expandHome(value, homeDir));
}

function choose(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return '';
}

// api_key 在 config 里只是一条固定说明：key 永远来自 env 或宿主安全凭证存储。
function assertApiKeyField(config) {
  if (!Object.hasOwn(config, 'api_key')) {
    return;
  }
  if (config.api_key !== API_KEY_PLACEHOLDER) {
    throw new Error(
      `config field api_key must be exactly "${API_KEY_PLACEHOLDER}"; use secure credential storage or MAKO_API_KEY`,
    );
  }
}

function normalizeModel(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error('config field model must be a non-empty string');
  }
  return trimmed;
}

function normalizeReasoningSupport(value = 'unknown') {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!REASONING_SUPPORT.includes(normalized)) {
    throw new Error(`reasoning_effort_support must be one of ${REASONING_SUPPORT.join(', ')}`);
  }
  return normalized;
}

function normalizeModelConnection(value, index = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`model_connections[${index}] must be an object`);
  }
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!id) throw new Error(`model_connections[${index}].id must be non-empty`);
  if (!name) throw new Error(`model_connections[${index}].name must be non-empty`);
  const ownCredentialRef = `connection:${id}`;
  const credentialRef = typeof value.credential_ref === 'string' && value.credential_ref.trim()
    ? value.credential_ref.trim()
    : ownCredentialRef;
  if (!/^connection:[A-Za-z0-9._-]+$/.test(credentialRef)) {
    throw new Error(`model_connections[${index}].credential_ref must reference a model profile`);
  }
  const kind = typeof value.kind === 'string' && value.kind.trim() ? value.kind.trim() : 'chat';
  if (!MODEL_KINDS.includes(kind)) {
    throw new Error(`model_connections[${index}].kind must be one of ${MODEL_KINDS.join(', ')}`);
  }
  return {
    id,
    name,
    base_url: gatewayBaseUrl(value.base_url, `model_connections[${index}].base_url`),
    model: normalizeModel(value.model),
    credential_ref: credentialRef,
    kind,
    image_input: kind === 'chat' && value.image_input === true,
    tool_support: kind === 'chat' && value.tool_support === true,
    reasoning_effort_support: normalizeReasoningSupport(
      kind === 'chat' ? value.reasoning_effort_support || 'unknown' : 'unsupported',
    ),
  };
}

function modelConnectionsField(fileConfig, fallback) {
  const raw = fileConfig.model_connections;
  if (raw === undefined || raw === null) {
    const connection = normalizeModelConnection({
      id: LEGACY_CONNECTION_ID,
      name: '默认连接',
      base_url: fallback.baseUrl,
      model: fallback.model,
      credential_ref: `connection:${LEGACY_CONNECTION_ID}`,
      kind: 'chat',
      image_input: fileConfig.image_support === true,
      tool_support: false,
      reasoning_effort_support: fileConfig.reasoning_effort_support || 'unknown',
    });
    return { connections: [connection], currentId: connection.id, migrated: true };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('config field model_connections must be a non-empty array');
  }
  const connections = raw.map(normalizeModelConnection);
  const ids = new Set();
  const names = new Set();
  for (const connection of connections) {
    const folded = connection.name.toLocaleLowerCase();
    if (ids.has(connection.id)) throw new Error(`duplicate model connection id ${connection.id}`);
    if (names.has(folded)) throw new Error(`duplicate model connection name ${connection.name}`);
    ids.add(connection.id);
    names.add(folded);
  }
  for (const connection of connections) {
    const ownerId = connection.credential_ref.slice('connection:'.length);
    const owner = connections.find((candidate) => candidate.id === ownerId);
    if (!owner) {
      throw new Error(`model connection ${connection.id} references an unknown credential owner`);
    }
    if (owner.credential_ref !== `connection:${owner.id}`) {
      throw new Error(`model connection ${connection.id} references a profile that is not a credential owner`);
    }
    if (owner.base_url !== connection.base_url) {
      throw new Error(`model connection ${connection.id} cannot share credentials across base URLs`);
    }
  }
  const currentId = typeof fileConfig.current_model_connection_id === 'string'
    ? fileConfig.current_model_connection_id.trim()
    : '';
  if (!ids.has(currentId)) {
    throw new Error('config field current_model_connection_id must reference a connection');
  }
  if (connections.find((connection) => connection.id === currentId)?.kind !== 'chat') {
    throw new Error('config field current_model_connection_id must reference a chat profile');
  }
  return { connections, currentId, migrated: false };
}

function updateModelConnectionsConfig(configPath, { connections, currentId }) {
  const normalized = connections.map(normalizeModelConnection);
  modelConnectionsField(
    { model_connections: normalized, current_model_connection_id: currentId },
    { baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL },
  );
  const config = readConfigFile(configPath);
  assertApiKeyField(config);
  const next = {
    ...config,
    model_connections_version: MODEL_CONNECTIONS_VERSION,
    model_connections: normalized,
    current_model_connection_id: currentId,
  };
  writeJsonAtomic(configPath, next);
  return next;
}

function currentModelConnection(config) {
  return config.model_connections.find(
    (connection) => connection.id === config.current_model_connection_id,
  );
}

// 只更新非敏感模型字段；读-改-写保留未知字段与既有占位。
function updateModelConfig(configPath, { baseUrl, model } = {}) {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const normalizedModel = normalizeModel(model);
  const config = readConfigFile(configPath);
  assertApiKeyField(config);
  const next = {
    ...config,
    base_url: normalizedBaseUrl,
    model: normalizedModel,
  };
  writeJsonAtomic(configPath, next);
  return next;
}

function loadConfig({
  userDataDir,
  env = process.env,
  homeDir = os.homedir(),
  configPath,
} = {}) {
  if (!userDataDir) {
    throw new Error('userDataDir is required');
  }

  const resolvedConfigPath = configPath || defaultConfigPath(userDataDir);

  const fileConfig = readConfigFile(resolvedConfigPath);
  assertApiKeyField(fileConfig);
  const configuredBaseUrl = expandEnv(stringField(fileConfig, 'base_url'), env);
  const legacyBaseUrl = normalizeBaseUrl(choose(
      configuredBaseUrl,
      env.MAKO_BASE_URL,
      DEFAULT_BASE_URL,
    ));
  const legacyModel = normalizeModel(choose(
      expandEnv(stringField(fileConfig, 'model'), env),
      env.MAKO_MODEL,
      DEFAULT_MODEL,
    ));
  const modelConnections = modelConnectionsField(fileConfig, {
    baseUrl: legacyBaseUrl,
    model: legacyModel,
  });
  const currentConnection = modelConnections.connections.find(
    (connection) => connection.id === modelConnections.currentId,
  );
  const explicitLegacyEndpoint = configuredBaseUrl.trim() !== '';
  const config = {
    base_url: currentConnection.base_url,
    model: currentConnection.model,
    reasoning_effort_support: currentConnection.reasoning_effort_support,
    model_connections_version: MODEL_CONNECTIONS_VERSION,
    model_connections: modelConnections.connections,
    current_model_connection_id: modelConnections.currentId,
    credential_binding_confirmed: !modelConnections.migrated || explicitLegacyEndpoint,
    taskdir: resolvePath(
      choose(
        expandEnv(stringField(fileConfig, 'taskdir'), env),
        env.MAKO_TASKDIR,
        path.join(userDataDir, 'task'),
      ),
      homeDir,
    ),
    workspace: resolvePath(
      choose(
        expandEnv(stringField(fileConfig, 'workspace'), env),
        env.MAKO_WORKSPACE,
        path.join(userDataDir, 'workspace'),
      ),
      homeDir,
    ),
    image_support: booleanField(fileConfig, 'image_support', false),
    approval_mode: approvalModeField(fileConfig),
    mcp_servers: mcpServersField(fileConfig),
    skill_dir: skillDirField(fileConfig, env, homeDir),
    skill_enabled: booleanField(fileConfig, 'skill_enabled', true),
    host_tools: hostToolsField(fileConfig),
    context_profile: contextProfileField(fileConfig.context_profile, 'context_profile'),
    model_context_profiles: modelContextProfilesField(fileConfig),
  };

  return { config, configPath: resolvedConfigPath };
}

function booleanField(config, field, fallback) {
  const value = config[field];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw new Error(`config field ${field} must be a boolean`);
  }
  return value;
}

function contextProfileField(value, field) {
  if (value === undefined || value === null) {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`config field ${field} must be an object`);
  }
  const allowed = new Set([
    'effective_context_tokens',
    'reserved_output_tokens',
    'estimator_id',
    'safety_margin_tokens',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`unknown ${field} field ${key}`);
    }
  }
  const integerField = (key) => {
    const item = value[key];
    if (!Number.isInteger(item) || item < 0 || item > 0xffff_ffff) {
      throw new Error(`config field ${field}.${key} must be an unsigned 32-bit integer`);
    }
    return item;
  };
  const effective = integerField('effective_context_tokens');
  const reserved = integerField('reserved_output_tokens');
  const safety = integerField('safety_margin_tokens');
  if (effective === 0 || reserved >= effective) {
    throw new Error(
      `config field ${field} requires effective_context_tokens > reserved_output_tokens`,
    );
  }
  const estimatorId = typeof value.estimator_id === 'string'
    ? value.estimator_id.trim()
    : '';
  if (!estimatorId) {
    throw new Error(`config field ${field}.estimator_id must be a non-empty string`);
  }
  return {
    effective_context_tokens: effective,
    reserved_output_tokens: reserved,
    estimator_id: estimatorId,
    safety_margin_tokens: safety,
  };
}

function modelContextProfilesField(config) {
  const value = config.model_context_profiles;
  if (value === undefined || value === null) {
    return {};
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('config field model_context_profiles must be an object');
  }
  const profiles = [];
  for (const [model, profile] of Object.entries(value)) {
    if (!model.trim()) {
      throw new Error('config field model_context_profiles keys must not be empty');
    }
    profiles.push([
      model,
      contextProfileField(profile, `model_context_profiles[${JSON.stringify(model)}]`),
    ]);
  }
  return Object.fromEntries(profiles);
}

function approvalModeField(config) {
  const value = stringField(config, 'approval_mode');
  if (value && !APPROVAL_MODES.includes(value)) {
    throw new Error(`config field approval_mode must be one of ${APPROVAL_MODES.join(', ')}`);
  }
  return value;
}

function mcpServersField(config) {
  const value = config.mcp_servers;
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('config field mcp_servers must be an array');
  }
  return value.map((server, index) => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) {
      throw new Error(`config mcp_servers[${index}] must be an object`);
    }
    if (typeof server.name !== 'string' || server.name.trim() === '') {
      throw new Error(`config mcp_servers[${index}].name must be a non-empty string`);
    }
    if (server.enabled !== undefined && typeof server.enabled !== 'boolean') {
      throw new Error(`config mcp_servers[${index}].enabled must be a boolean`);
    }
    return { ...server };
  });
}

function skillDirField(config, env, homeDir) {
  const value = expandEnv(stringField(config, 'skill_dir'), env);
  return value.trim() ? resolvePath(value, homeDir) : '';
}

function hostToolsField(config) {
  const value = config.host_tools;
  if (value === undefined || value === null) {
    return { allowed_origins: [], exec_allowlist: [] };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('config field host_tools must be an object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'allowed_origins' && key !== 'exec_allowlist') {
      throw new Error(`unknown host_tools field ${key}`);
    }
  }
  const origins = value.allowed_origins ?? [];
  if (!Array.isArray(origins)) {
    throw new Error('config field host_tools.allowed_origins must be an array');
  }
  const allowedOrigins = origins.map((origin, index) => {
    if (typeof origin !== 'string') {
      throw new Error(`host_tools.allowed_origins[${index}] must be a string`);
    }
    let parsed;
    try {
      parsed = new URL(origin);
    } catch (_error) {
      throw new Error(`host_tools.allowed_origins[${index}] must be a valid HTTPS origin`);
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash ||
        parsed.search || parsed.pathname !== '/' || parsed.port || net.isIP(parsed.hostname)) {
      throw new Error(`host_tools.allowed_origins[${index}] must be an exact public HTTPS origin`);
    }
    return parsed.origin;
  });
  const programs = value.exec_allowlist ?? [];
  if (!Array.isArray(programs)) {
    throw new Error('config field host_tools.exec_allowlist must be an array');
  }
  const execAllowlist = programs.map((program, index) => {
    if (typeof program !== 'string' || !/^[A-Za-z0-9._+-]{1,64}$/.test(program)) {
      throw new Error(`host_tools.exec_allowlist[${index}] must be a program basename`);
    }
    return program;
  });
  return {
    allowed_origins: [...new Set(allowedOrigins)],
    exec_allowlist: [...new Set(execAllowlist)],
  };
}

function approvalModeForHostTools(mode, hostToolNames = []) {
  return mode === 'full-access' && hostToolNames.includes('mako__process__exec')
    ? 'on-request'
    : mode;
}

// 唯一的 engine config 组装函数：纯 core 只接收通用字段，系统边界留在 desktop。
function toCoreConfig(
  config,
  { taskdir, approvalMode, hostToolNames = [], modelSnapshot = null } = {},
) {
  const core = {
    taskdir: taskdir || config.taskdir,
    base_url: gatewayBaseUrl(modelSnapshot?.baseUrl || config.base_url),
    model: modelSnapshot?.model || config.model,
    reasoning_effort_support:
      modelSnapshot?.reasoningEffortSupport || config.reasoning_effort_support || 'unknown',
    builtin_tools: false,
    allowed_tools: [...hostToolNames],
  };
  const mode = approvalModeForHostTools(
    approvalMode || config.approval_mode,
    hostToolNames,
  );
  if (mode) {
    core.approval_mode = mode;
  }
  if (config.image_support) {
    core.image_support = true;
  }
  if (config.context_profile) {
    core.context_profile = { ...config.context_profile };
  }
  if (config.model_context_profiles && Object.keys(config.model_context_profiles).length > 0) {
    core.model_context_profiles = Object.fromEntries(
      Object.entries(config.model_context_profiles).map(([model, profile]) => [
        model,
        { ...profile },
      ]),
    );
  }
  return core;
}

module.exports = {
  APPROVAL_MODES,
  API_KEY_PLACEHOLDER,
  DEFAULT_BASE_URL,
  defaultConfigPath,
  readConfigFile,
  DEFAULT_MODEL,
  LEGACY_CONNECTION_ID,
  MODEL_CONNECTIONS_VERSION,
  MODEL_KINDS,
  REASONING_SUPPORT,
  currentModelConnection,
  loadConfig,
  normalizeBaseUrl,
  normalizeModel,
  normalizeModelConnection,
  normalizeReasoningSupport,
  hostToolsField,
  approvalModeForHostTools,
  updateModelConfig,
  updateModelConnectionsConfig,
  toCoreConfig,
};
