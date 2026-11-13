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
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake',
    builtin_tools: false,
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
    () => binding.engineCreate(JSON.stringify({ taskdir: '', builtin_tools: false })),
    /taskdir must not be empty/,
  );
});

test('explicit-key create and per-run options use the committed ABI', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-explicit-key-'));
  const binding = createBinding();
  const engine = binding.engineCreateWithApiKey(
    JSON.stringify({
      taskdir: path.join(temp, 'task'),
      base_url: 'http://127.0.0.1:1/v1',
      model: 'engine-default',
      reasoning_effort_support: 'supported',
      builtin_tools: false,
    }),
    'per-engine-test-key',
  );
  try {
    const run = binding.submitInputWithOptions(engine, 'hello', [], {
      model: 'run-model',
      reasoning_effort: 'low',
    });
    assert.ok(run);
    binding.runDestroy(run);
  } finally {
    binding.engineDestroy(engine);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('exposes all 27 ABI functions from mako_core.h', () => {
  const binding = createBinding();
  const expected = [
    // v3 的 13 个
    'engineCreate',
    'engineCreateWithApiKey',
    'load',
    'loadWithApiKey',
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
    // v6/v8 新增 7 个
    'submitInput',
    'continueTaskInput',
    'submitInputWithOptions',
    'continueTaskInputWithOptions',
    'steer',
    'enqueue',
    'cancelQueued',
    'queueSnapshot',
    'nextRun',
    // host-tools 追加 3 个
    'registerHostTools',
    'pollHostTool',
    'completeHostTool',
  ];
  assert.equal(expected.length, 27);
  for (const name of expected) {
    assert.equal(typeof binding[name], 'function', `${name} is missing`);
  }
  assert.equal(binding.EXPORT_ALL, 0xffffffffffffffffn);
  assert.equal(binding.STEER_INJECTED, 0xffffffffffffffffn);
  assert.equal(typeof binding.encodeImages, 'function');
});

test('registers a host manifest once and polls the empty engine queue', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-host-binding-'));
  const binding = createBinding();
  const manifest = JSON.stringify({
    schema_version: 1,
    provider: 'mako-tools',
    tools: [{
      name: 'mako__files__read_text',
      description: 'Read text',
      input_schema: { type: 'object', additionalProperties: false },
      effect: 'read_only',
      timeout_ms: 1000,
    }],
  });
  const engine = binding.engineCreate(JSON.stringify({
    taskdir: path.join(temp, 'task'),
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake',
    builtin_tools: false,
  }));
  try {
    binding.registerHostTools(engine, manifest);
    assert.equal(binding.pollHostTool(engine).code, CODES.POLL_EMPTY);
    assert.throws(
      () => binding.registerHostTools(engine, manifest),
      (error) => error.code === CODES.ERR_STATE_MISUSE,
    );
  } finally {
    binding.engineDestroy(engine);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('encodeImages produces a 4-byte zero frame for an empty list', () => {
  const { encodeImages } = require('../src/binding');
  const frame = encodeImages([]);
  assert.equal(frame.length, 4);
  assert.equal(frame.readUInt32LE(0), 0);
});

test('encodeImages frames a path image as kind=0 with length-prefixed fields', () => {
  const { encodeImages } = require('../src/binding');
  const frame = encodeImages([{ kind: 'path', path: '/tmp/a.png', mime: '' }]);
  // u32 count
  assert.equal(frame.readUInt32LE(0), 1);
  // u8 kind=0
  assert.equal(frame.readUInt8(4), 0);
  // u16 mime_len=0
  assert.equal(frame.readUInt16LE(5), 0);
  // u32 data_len = byte length of the path
  assert.equal(frame.readUInt32LE(7), Buffer.byteLength('/tmp/a.png', 'utf8'));
  assert.equal(frame.subarray(11).toString('utf8'), '/tmp/a.png');
});

test('encodeImages writes data_len after the mime bytes, as the header specifies', () => {
  const { encodeImages } = require('../src/binding');
  const frame = encodeImages([
    { kind: 'path', path: '/tmp/a.png', mime: 'image/png' },
    { kind: 'inline', data: 'QUJD', mime: 'image/gif' },
  ]);
  let offset = 0;
  assert.equal(frame.readUInt32LE(offset), 2);
  offset += 4;
  const expected = [
    [0, 'image/png', '/tmp/a.png'],
    [1, 'image/gif', 'QUJD'],
  ];
  for (const [kind, mime, data] of expected) {
    assert.equal(frame.readUInt8(offset), kind);
    const mimeLength = frame.readUInt16LE(offset + 1);
    assert.equal(frame.subarray(offset + 3, offset + 3 + mimeLength).toString('utf8'), mime);
    offset += 3 + mimeLength;
    const dataLength = frame.readUInt32LE(offset);
    assert.equal(frame.subarray(offset + 4, offset + 4 + dataLength).toString('utf8'), data);
    offset += 4 + dataLength;
  }
  assert.equal(offset, frame.length);
});

test('submit_input with an empty frame drives a run just like submit', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-submit-input-'));
  const binding = createBinding();
  const config = JSON.stringify({
    taskdir: path.join(temp, 'task'),
    base_url: 'http://127.0.0.1:1/v1',
    model: 'fake',
    model_timeout_ms: 1000,
    builtin_tools: false,
  });
  const engine = binding.engineCreate(config);
  try {
    // 空图片帧应被文字入口接受（count=0），不因 image_support=false 在入口被拒。
    const run = binding.submitInput(engine, 'hello with no images', []);
    assert.ok(run, 'submit_input returned a run handle');
    binding.runDestroy(run);
  } finally {
    binding.engineDestroy(engine);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('the input queue snapshot is empty and cancel_queued is a no-op when nothing is queued', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-queue-'));
  const binding = createBinding();
  const engine = binding.engineCreate(
    JSON.stringify({
      taskdir: path.join(temp, 'task'),
      base_url: 'http://127.0.0.1:1/v1',
      model: 'fake',
      builtin_tools: false,
    }),
  );
  try {
    assert.deepEqual(binding.queueSnapshot(engine), []);
    // 取消一个不存在的 id 不是错误，返回 false（没有待执行项被移除）。
    assert.equal(binding.cancelQueued(engine, 999n), false);
    // 没有 run 在飞且无队列时，next_run 返回 null（POLL_EMPTY 语义）。
    assert.equal(binding.nextRun(engine), null);
  } finally {
    binding.engineDestroy(engine);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('poll, export, and load round-trip through length-prefixed buffers', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-roundtrip-'));
  const binding = createBinding();
  const config = (taskdir) =>
    JSON.stringify({
      taskdir,
      base_url: 'http://127.0.0.1:1/v1',
      model: 'fake',
      model_timeout_ms: 1000,
      builtin_tools: false,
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
  assert.deepEqual(eventTypes.filter((type) => type !== 'model_usage'), ['error']);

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
