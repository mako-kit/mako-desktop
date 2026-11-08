'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { CODES } = require('../src/binding');
const { HostToolScheduler } = require('../src/host-tools/scheduler');

function bytes(message) {
  return { code: CODES.POLL_OK, bytes: Buffer.from(JSON.stringify(message)) };
}

function call(id = 'request-1') {
  return {
    type: 'call',
    request_id: id,
    run_id: 'run-1',
    call_id: 'call-1',
    tool: 'mako__files__read_text',
    arguments: { path: 'a.txt' },
    deadline_ms: 1000,
  };
}

test('scheduler polls, executes once, and completes on a later main-thread tick', async () => {
  const queue = [bytes(call())];
  const completions = [];
  const states = [];
  let executions = 0;
  const scheduler = new HostToolScheduler({
    engine: {},
    binding: {
      pollHostTool: () => queue.shift() || { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) },
      completeHostTool: (_engine, requestId, result) => completions.push({ requestId, result: JSON.parse(result) }),
    },
    hostTools: {
      async execute() {
        executions += 1;
        return { ok: true, content: { text: 'ok' }, summary: 'read', metadata: {} };
      },
    },
    onState: (state) => states.push(state),
  });

  assert.equal(scheduler.tick(), true);
  assert.equal(completions.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.tick(), true);
  assert.equal(executions, 1);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].requestId, 'request-1');
  assert.deepEqual(states.map((state) => state.state), ['running', 'completed']);
});

test('cancel removes an in-flight call and prevents a late completion', async () => {
  const queue = [bytes(call())];
  const completions = [];
  let aborted = false;
  const scheduler = new HostToolScheduler({
    engine: {},
    binding: {
      pollHostTool: () => queue.shift() || { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) },
      completeHostTool: (...args) => completions.push(args),
    },
    hostTools: {
      execute(_message, signal) {
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve({ ok: false, error: { code: 'cancelled', message: 'cancelled', retryable: false, details: {} } });
          });
        });
      },
    },
  });
  scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  queue.push(bytes({ type: 'cancel', request_id: 'request-1', reason: 'run_cancelled' }));
  scheduler.tick();
  assert.equal(aborted, true);
  assert.equal(completions.length, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('state misuse on complete is treated as a late result without retry', async () => {
  const queue = [bytes(call())];
  const states = [];
  let attempts = 0;
  const scheduler = new HostToolScheduler({
    engine: {},
    binding: {
      pollHostTool: () => queue.shift() || { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) },
      completeHostTool() {
        attempts += 1;
        const error = new Error('late');
        error.code = CODES.ERR_STATE_MISUSE;
        throw error;
      },
    },
    hostTools: {
      async execute() {
        return { ok: true, content: {}, summary: 'done', metadata: {} };
      },
    },
    onState: (state) => states.push(state.state),
  });
  scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.tick();
  scheduler.tick();
  assert.equal(attempts, 1);
  assert.equal(scheduler.pendingCount, 0);
  assert.deepEqual(states, ['running', 'late']);
});

test('a call cancelled in the same poll batch is never dispatched', async () => {
  const queue = [
    bytes(call()),
    bytes({ type: 'cancel', request_id: 'request-1', reason: 'run_cancelled' }),
  ];
  let executions = 0;
  const scheduler = new HostToolScheduler({
    engine: {},
    binding: {
      pollHostTool: () => queue.shift() || { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) },
      completeHostTool() {
        throw new Error('must not complete');
      },
    },
    hostTools: {
      async execute() {
        executions += 1;
        return { ok: true, content: {}, summary: 'unexpected', metadata: {} };
      },
    },
  });
  scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.tick();
  assert.equal(executions, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('a duplicate request id is never executed again after completion', async () => {
  const duplicate = call('same-request');
  const queue = [bytes(duplicate)];
  let executions = 0;
  let completions = 0;
  const scheduler = new HostToolScheduler({
    engine: {},
    binding: {
      pollHostTool: () => queue.shift() || { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) },
      completeHostTool: () => { completions += 1; },
    },
    hostTools: {
      async execute() {
        executions += 1;
        return { ok: true, content: {}, summary: 'done', metadata: {} };
      },
    },
  });
  scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.tick();
  queue.push(bytes(duplicate));
  scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.tick();
  assert.equal(executions, 1);
  assert.equal(completions, 1);
});

test('deadline expiry aborts execution and completes one timeout envelope', async () => {
  const queue = [bytes({ ...call(), deadline_ms: 5 })];
  const completions = [];
  let aborted = false;
  const scheduler = new HostToolScheduler({
    engine: {},
    binding: {
      pollHostTool: () => queue.shift() || { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) },
      completeHostTool: (_engine, _requestId, result) => completions.push(JSON.parse(result)),
    },
    hostTools: {
      execute(_message, signal) {
        return new Promise(() => {
          signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        });
      },
    },
  });
  scheduler.tick();
  await new Promise((resolve) => setTimeout(resolve, 15));
  scheduler.tick();
  assert.equal(aborted, true);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].ok, false);
  assert.equal(completions[0].error.code, 'timeout');
});

test('an invalid local result becomes a safe internal failure', async () => {
  const queue = [bytes(call())];
  const completions = [];
  const scheduler = new HostToolScheduler({
    engine: {},
    binding: {
      pollHostTool: () => queue.shift() || { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) },
      completeHostTool: (_engine, _requestId, result) => completions.push(JSON.parse(result)),
    },
    hostTools: { execute: async () => ({ ok: true }) },
  });
  scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.tick();
  assert.deepEqual(completions, [{
    ok: false,
    error: { code: 'failed', message: 'Host tool execution failed', retryable: false, details: {} },
  }]);
});
