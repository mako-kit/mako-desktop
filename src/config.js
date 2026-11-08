'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { writeJsonAtomic } = require('./json-file');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const CONFIG_RELATIVE_PATH = path.join('.mako', 'mako.config.json');
const API_KEY_PLACEHOLDER = '${MAKO_API_KEY}';
const ANY_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const APPROVAL_MODES = Object.freeze(['read-only', 'on-request', 'full-access']);

function defaultConfigPath(homeDir = os.homedir()) {
  return path.join(homeDir, CONFIG_RELATIVE_PATH);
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

// api_key 在 config 里只是一条固定说明：key 永远来自 env 或 auth.json。
function assertApiKeyField(config) {
  if (!Object.hasOwn(config, 'api_key')) {
    return;
  }
  if (config.api_key !== API_KEY_PLACEHOLDER) {
    throw new Error(
      `config field api_key must be exactly "${API_KEY_PLACEHOLDER}"; store the key in auth.json or MAKO_API_KEY`,
    );
  }
}

function normalizeBaseUrl(value, field = 'base_url') {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error(`config field ${field} must be a non-empty URL`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_err) {
    throw new Error(`config field ${field} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`config field ${field} must use http or https`);
  }
  return trimmed.replace(/\/+$/, '');
}

function normalizeModel(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error('config field model must be a non-empty string');
  }
  return trimmed;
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
  configPath = defaultConfigPath(homeDir),
} = {}) {
  if (!userDataDir) {
    throw new Error('userDataDir is required');
  }

  const fileConfig = readConfigFile(configPath);
  assertApiKeyField(fileConfig);
  const config = {
    base_url: choose(
      expandEnv(stringField(fileConfig, 'base_url'), env),
      env.MAKO_BASE_URL,
      DEFAULT_BASE_URL,
    ),
    model: choose(
      expandEnv(stringField(fileConfig, 'model'), env),
      env.MAKO_MODEL,
      DEFAULT_MODEL,
    ),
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
  };

  return { config, configPath };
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
function toCoreConfig(config, { taskdir, approvalMode, hostToolNames = [] } = {}) {
  const core = {
    taskdir: taskdir || config.taskdir,
    base_url: config.base_url,
    model: config.model,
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
  return core;
}

module.exports = {
  APPROVAL_MODES,
  API_KEY_PLACEHOLDER,
  DEFAULT_BASE_URL,
  defaultConfigPath,
  readConfigFile,
  DEFAULT_MODEL,
  loadConfig,
  normalizeBaseUrl,
  normalizeModel,
  hostToolsField,
  approvalModeForHostTools,
  updateModelConfig,
  toCoreConfig,
};
