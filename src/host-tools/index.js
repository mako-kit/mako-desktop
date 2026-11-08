'use strict';

const { failure, success } = require('./errors');
const { buildManifest, TOOL_NAMES } = require('./manifest');
const { NetworkFetch } = require('./network-fetch');
const { ProcessExec } = require('./process-exec');
const { WorkspaceFiles } = require('./workspace-files');

class DesktopHostTools {
  constructor({
    workspaceRoot,
    deniedRoots = [],
    allowedOrigins = [],
    execAllowlist = [],
    networkOptions = {},
    processOptions = {},
  } = {}) {
    this.manifest = buildManifest({ allowedOrigins, execAllowlist });
    this.toolNames = this.manifest.tools.map((tool) => tool.name);
    this.files = new WorkspaceFiles(workspaceRoot, { deniedRoots });
    this.network = allowedOrigins.length > 0
      ? new NetworkFetch({ allowedOrigins, ...networkOptions })
      : null;
    this.process = execAllowlist.length > 0
      ? new ProcessExec({ workspaceFiles: this.files, allowlist: execAllowlist, ...processOptions })
      : null;
  }

  async execute(message, signal) {
    try {
      let content;
      switch (message.tool) {
        case TOOL_NAMES.LIST:
          content = await this.files.list(message.arguments, signal);
          break;
        case TOOL_NAMES.READ:
          content = await this.files.readText(message.arguments, signal);
          break;
        case TOOL_NAMES.WRITE:
          content = await this.files.writeText(message.arguments, signal);
          break;
        case TOOL_NAMES.FETCH:
          if (!this.network) throw new Error('fetch tool was not registered');
          content = await this.network.fetch(message.arguments, signal);
          break;
        case TOOL_NAMES.EXEC:
          if (!this.process) throw new Error('exec tool was not registered');
          content = await this.process.exec(message.arguments, signal);
          break;
        default:
          throw new Error('unknown registered host tool');
      }
      return success(content, summaryFor(message.tool, content));
    } catch (error) {
      return failure(error);
    }
  }
}

function summaryFor(tool, content) {
  switch (tool) {
    case TOOL_NAMES.LIST:
      return `Listed ${content.entries.length} workspace entries`;
    case TOOL_NAMES.READ:
      return `Read workspace text through line ${content.end_line}`;
    case TOOL_NAMES.WRITE:
      return `${content.created ? 'Created' : 'Updated'} ${content.path}`;
    case TOOL_NAMES.FETCH:
      return `Fetched ${content.url} (HTTP ${content.status})`;
    case TOOL_NAMES.EXEC:
      return `Process exited with code ${content.exit_code}`;
    default:
      return 'Host tool completed';
  }
}

function createDesktopHostTools(options) {
  return new DesktopHostTools(options);
}

module.exports = {
  DesktopHostTools,
  TOOL_NAMES,
  createDesktopHostTools,
};
