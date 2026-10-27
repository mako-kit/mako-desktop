'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const CONFIG_RELATIVE_PATH = path.join('.mako', 'mako.config.json');
const API_KEY_PLACEHOLDER = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ANY_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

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

function resolveApiKey(config, env) {
  const value = stringField(config, 'api_key');
  if (value.trim() === '') {
    return env.MAKO_API_KEY ?? '';
  }

  const match = value.match(API_KEY_PLACEHOLDER);
  if (!match) {
    throw new Error('config field api_key must be a ${ENV_VAR} placeholder or blank');
  }
  const name = match[1];
  const apiKey = env[name];
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new Error(`config field api_key references unset environment variable ${name}`);
  }
  return apiKey;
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
  };

  return { config, apiKey: resolveApiKey(fileConfig, env) };
}

function toCoreConfig(config) {
  return {
    taskdir: config.taskdir,
    workspace_root: config.workspace,
    base_url: config.base_url,
    model: config.model,
  };
}

function requireApiKey(apiKey) {
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new Error(
      '缺少 API key；请设置 MAKO_API_KEY，或在 ~/.mako/mako.config.json 中使用 ${ENV_VAR} 占位',
    );
  }
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  loadConfig,
  requireApiKey,
  toCoreConfig,
};
