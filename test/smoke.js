'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBinding, CODES } = require('../src/binding');

if (!process.env.MAKO_API_KEY) {
  throw new Error('MAKO_API_KEY is required for the dylib smoke test');
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-desktop-smoke-'));
const binding = createBinding();
const engine = binding.engineCreate(
  JSON.stringify({
    taskdir: path.join(root, 'task'),
    workspace_root: path.join(root, 'workspace'),
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake',
  }),
);

try {
  const status = binding.taskStatus(engine);
  if (status !== CODES.STATUS_IDLE) {
    throw new Error(`expected IDLE, got ${status}`);
  }
  console.log(`ok ${binding.libraryPath} status=${status}`);
} finally {
  binding.engineDestroy(engine);
  fs.rmSync(root, { recursive: true, force: true });
}
