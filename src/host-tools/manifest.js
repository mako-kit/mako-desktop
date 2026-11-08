'use strict';

const TOOL_NAMES = Object.freeze({
  LIST: 'mako__files__list',
  READ: 'mako__files__read_text',
  WRITE: 'mako__files__write_text',
  FETCH: 'mako__network__fetch',
  EXEC: 'mako__process__exec',
});

const pathProperty = Object.freeze({
  type: 'string',
  minLength: 1,
  description: 'Workspace-relative path using / separators.',
});

const BASE_TOOLS = Object.freeze([
  {
    name: TOOL_NAMES.LIST,
    description: 'List the direct children of one workspace directory without following symlinks.',
    input_schema: {
      type: 'object',
      properties: { path: pathProperty },
      required: ['path'],
      additionalProperties: false,
    },
    effect: 'read_only',
    timeout_ms: 10000,
  },
  {
    name: TOOL_NAMES.READ,
    description: 'Read a bounded UTF-8 workspace file and return its whole-file SHA-256.',
    input_schema: {
      type: 'object',
      properties: {
        path: pathProperty,
        start_line: { type: 'integer', minimum: 1, default: 1 },
        max_lines: { type: 'integer', minimum: 1, maximum: 2000, default: 400 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    effect: 'read_only',
    timeout_ms: 10000,
  },
  {
    name: TOOL_NAMES.WRITE,
    description: 'Atomically write one UTF-8 workspace file after checking its expected SHA-256.',
    input_schema: {
      type: 'object',
      properties: {
        path: pathProperty,
        content: { type: 'string', maxLength: 1048576 },
        expected_sha256: {
          oneOf: [
            { type: 'string', pattern: '^[0-9a-f]{64}$' },
            { type: 'null' },
          ],
        },
      },
      required: ['path', 'content', 'expected_sha256'],
      additionalProperties: false,
    },
    effect: 'side_effect',
    timeout_ms: 10000,
  },
]);

const FETCH_TOOL = Object.freeze({
  name: TOOL_NAMES.FETCH,
  description: 'Fetch one allowlisted HTTPS URL with SSRF, redirect, type, and size limits.',
  input_schema: {
    type: 'object',
    properties: { url: { type: 'string', format: 'uri', minLength: 1 } },
    required: ['url'],
    additionalProperties: false,
  },
  effect: 'side_effect',
  timeout_ms: 30000,
});

const EXEC_TOOL = Object.freeze({
  name: TOOL_NAMES.EXEC,
  description: 'Run one explicitly allowlisted program without a shell inside a workspace cwd.',
  input_schema: {
    type: 'object',
    properties: {
      program: {
        type: 'string',
        pattern: '^[A-Za-z0-9._+-]+$',
        minLength: 1,
        maxLength: 64,
      },
      args: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string', maxLength: 4096 },
      },
      cwd: pathProperty,
      timeout_ms: { type: 'integer', minimum: 100, maximum: 120000, default: 30000 },
    },
    required: ['program', 'args', 'cwd', 'timeout_ms'],
    additionalProperties: false,
  },
  effect: 'side_effect',
  timeout_ms: 125000,
});

function buildManifest({ allowedOrigins = [], execAllowlist = [] } = {}) {
  const tools = [...BASE_TOOLS];
  if (allowedOrigins.length > 0) {
    tools.push(FETCH_TOOL);
  }
  if (execAllowlist.length > 0) {
    tools.push(EXEC_TOOL);
  }
  return { schema_version: 1, provider: 'mako-tools', tools };
}

module.exports = {
  TOOL_NAMES,
  buildManifest,
};
