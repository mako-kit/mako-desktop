'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBinding, CODES } = require('../src/binding');

process.env.MAKO_API_KEY = 'binding-test-key';

test('loads the real dylib, creates an engine, and reads IDLE', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-binding-'));
  const binding = createBinding();
  const config = JSON.stringify({
    taskdir: path.join(temp, 'task'),
    workspace_root: path.join(temp, 'workspace'),
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake',
  });

  const engine = binding.engineCreate(config);
  try {
    assert.equal(binding.taskStatus(engine), CODES.STATUS_IDLE);
  } finally {
    binding.engineDestroy(engine);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('surfaces synchronous C ABI errors through mako_last_error', () => {
  const binding = createBinding();
  assert.throws(
    () => binding.engineCreate(JSON.stringify({ taskdir: '' })),
    /taskdir must not be empty/,
  );
});

test('exposes every symbol from mako_core.h', () => {
  const binding = createBinding();
  const expected = [
    'engineCreate',
    'load',
    'engineDestroy',
    'runDestroy',
    'submit',
    'continueTask',
    'resume',
    'taskStatus',
    'pollEvent',
    'decide',
    'cancel',
    'export',
    'lastError',
  ];
  for (const name of expected) {
    assert.equal(typeof binding[name], 'function', `${name} is missing`);
  }
  assert.equal(binding.EXPORT_ALL, 0xffffffffffffffffn);
});

test('poll, export, and load round-trip through length-prefixed buffers', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-roundtrip-'));
  const binding = createBinding();
  const config = (taskdir) =>
    JSON.stringify({
      taskdir,
      workspace_root: path.join(temp, 'workspace'),
      base_url: 'http://127.0.0.1:1/v1',
      model: 'fake',
      model_timeout_ms: 1000,
    });

  const source = binding.engineCreate(config(path.join(temp, 'source')));
  const run = binding.submit(source, 'hello');
  const eventTypes = [];
  for (;;) {
    const polled = binding.pollEvent(run);
    if (polled.code === CODES.POLL_CLOSED) {
      break;
    }
    if (polled.code === CODES.POLL_EMPTY) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      continue;
    }
    assert.equal(polled.code, CODES.POLL_OK);
    eventTypes.push(JSON.parse(polled.bytes.toString('utf8')).event.type);
  }
  binding.runDestroy(run);
  assert.deepEqual(eventTypes, ['error']);

  const exported = binding.export(source);
  binding.engineDestroy(source);

  const loaded = binding.load(config(path.join(temp, 'loaded')), exported);
  try {
    assert.equal(binding.taskStatus(loaded), CODES.STATUS_FAILED);
    assert.equal(binding.export(loaded), exported);
  } finally {
    binding.engineDestroy(loaded);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
