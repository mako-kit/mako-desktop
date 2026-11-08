'use strict';

const fs = require('node:fs');
const { writeJsonAtomic } = require('./json-file');
const { readConfigFile } = require('./config');

// 能力视图：显示共享配置里“配置了什么”，不是 core 实际装配成功了什么（core 暂无查询 api）。
// env 只给变量名，值永远不出 main 进程。

function describeCapabilities(config, { exists = fs.existsSync } = {}) {
  return {
    imageSupport: Boolean(config.image_support),
    hostTools: {
      files: true,
      allowedOrigins: [...(config.host_tools?.allowed_origins || [])],
      execAllowlist: [...(config.host_tools?.exec_allowlist || [])],
    },
    mcpServers: (config.mcp_servers || []).map((server) => ({
      name: server.name,
      command: typeof server.command === 'string' ? server.command : '',
      args: Array.isArray(server.args) ? server.args.map(String) : [],
      envNames: Array.isArray(server.env) ? server.env.map(String) : [],
      effect: typeof server.effect === 'string' ? server.effect : 'network',
      enabled: server.enabled !== false,
    })),
    skill: config.skill_dir
      ? {
          dir: config.skill_dir,
          exists: exists(config.skill_dir),
          enabled: config.skill_enabled !== false,
        }
      : null,
  };
}

// 读-改-写共享配置：只动目标条目的 enabled / 顶层 skill_enabled，其余字段原样保留。
function setCapabilityEnabled(configPath, target, enabled) {
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled must be a boolean');
  }
  const file = readConfigFile(configPath);
  if (target && target.kind === 'mcp') {
    const servers = Array.isArray(file.mcp_servers) ? file.mcp_servers : [];
    const server = servers.find((item) => item && item.name === target.name);
    if (!server) {
      throw new Error(`配置中没有名为 ${target.name} 的 MCP server`);
    }
    if (enabled) {
      delete server.enabled;
    } else {
      server.enabled = false;
    }
  } else if (target && target.kind === 'skill') {
    if (!file.skill_dir) {
      throw new Error('配置中没有 skill_dir');
    }
    if (enabled) {
      delete file.skill_enabled;
    } else {
      file.skill_enabled = false;
    }
  } else {
    throw new Error('未知的能力类型');
  }
  writeJsonAtomic(configPath, file);
  return file;
}

module.exports = {
  describeCapabilities,
  setCapabilityEnabled,
};
