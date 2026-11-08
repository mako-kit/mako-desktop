'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Session } = require('../src/session');
const { CODES } = require('../src/binding');
const { waitFor } = require('./fake-model-server');

function envelope(type, body = {}) {
  return Buffer.from(JSON.stringify({ run_id: 'run', seq: 1, event: { type, ...body } }));
}

test('engine creation registers the complete host manifest before status and submit', async () => {
  const order = [];
  const engine = { id: 1, status: CODES.STATUS_IDLE };
  const binding = {
    engineCreate() {
      order.push('create');
      return engine;
    },
    registerHostTools(_engine, manifest) {
      order.push('register');
      assert.equal(JSON.parse(manifest).provider, 'mako-tools');
    },
    taskStatus() {
      order.push('status');
      return engine.status;
    },
    submit() {
      order.push('submit');
      engine.status = CODES.STATUS_DONE;
      return { id: 1 };
    },
    pollEvent() {
      if (!order.includes('done')) {
        order.push('done');
        return { code: CODES.POLL_OK, bytes: envelope('done', { answer: 'ok', turns: 1 }) };
      }
      return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
    },
    pollHostTool() {
      return { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) };
    },
    nextRun: () => null,
    queueSnapshot: () => [],
    runDestroy() {},
    engineDestroy() {},
  };
  const session = new Session({
    binding,
    configJson: '{}',
    hostTools: {
      manifest: { schema_version: 1, provider: 'mako-tools', tools: [] },
      execute: async () => ({ ok: true, content: {}, summary: 'ok', metadata: {} }),
    },
    pollIntervalMs: 1,
  });
  session.open();
  await session.startTurn('hello');
  assert.deepEqual(order.slice(0, 4), ['create', 'register', 'status', 'status']);
  assert.ok(order.indexOf('register') < order.indexOf('submit'));
});

test('new turns freeze model and reasoning options while resume remains optionless', async () => {
  const engine = { status: CODES.STATUS_IDLE };
  const received = [];
  let delivered = false;
  const binding = {
    engineCreate: () => engine,
    taskStatus: () => engine.status,
    submitInputWithOptions(_engine, goal, images, options) {
      received.push({ goal, images, options });
      engine.status = CODES.STATUS_DONE;
      return {};
    },
    pollEvent() {
      if (!delivered) {
        delivered = true;
        return { code: CODES.POLL_OK, bytes: envelope('done', { answer: 'ok', turns: 1 }) };
      }
      return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
    },
    nextRun: () => null,
    queueSnapshot: () => [],
    runDestroy() {},
    engineDestroy() {},
  };
  const session = new Session({
    binding,
    configJson: '{}',
    runOptions: { model: 'first', reasoning_effort: 'low' },
    pollIntervalMs: 1,
  });
  session.open();
  const turn = session.startTurn('hello');
  session.setRunOptions({ model: 'later', reasoning_effort: 'high' });
  await turn;
  assert.deepEqual(received, [{
    goal: 'hello',
    images: [],
    options: { model: 'first', reasoning_effort: 'low' },
  }]);
});

test('each drive tick yields to host polling after at most 32 events', async () => {
  const engine = { status: CODES.STATUS_IDLE };
  let eventPolls = 0;
  let firstHostPollAt = null;
  let hostMessageSent = false;
  let completed = 0;
  const binding = {
    engineCreate: () => engine,
    registerHostTools() {},
    taskStatus: () => engine.status,
    submit: () => {
      engine.status = CODES.STATUS_RUNNING;
      return {};
    },
    pollEvent() {
      eventPolls += 1;
      if (eventPolls <= 40) return { code: CODES.POLL_OK, bytes: envelope('text_delta', { text: '.' }) };
      if (eventPolls === 41) {
        engine.status = CODES.STATUS_DONE;
        return { code: CODES.POLL_OK, bytes: envelope('done', { answer: 'ok', turns: 1 }) };
      }
      return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
    },
    pollHostTool() {
      if (firstHostPollAt === null) firstHostPollAt = eventPolls;
      if (!hostMessageSent) {
        hostMessageSent = true;
        return {
          code: CODES.POLL_OK,
          bytes: Buffer.from(JSON.stringify({
            type: 'call',
            request_id: 'request-1',
            run_id: 'run-1',
            call_id: 'call-1',
            tool: 'mako__files__read_text',
            arguments: { path: 'a.txt' },
            deadline_ms: 1000,
          })),
        };
      }
      return { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) };
    },
    completeHostTool() { completed += 1; },
    nextRun: () => null,
    queueSnapshot: () => [],
    runDestroy() {},
    engineDestroy() {},
  };
  const session = new Session({
    binding,
    configJson: '{}',
    hostTools: {
      manifest: { schema_version: 1, provider: 'mako-tools', tools: [] },
      execute: async () => ({ ok: true, content: {}, summary: 'ok', metadata: {} }),
    },
    pollIntervalMs: 1,
  });
  session.open();
  await session.startTurn('fairness');
  assert.equal(firstHostPollAt, 32);
  assert.equal(completed, 1);
});

test('handle_confirm is only displayed; the user decision is forwarded to core', async () => {
  const events = [];
  const decisions = [];
  const engine = { id: 1, status: CODES.STATUS_IDLE };
  const run = { id: 1 };
  let phase = 'confirm';
  let session;

  const binding = {
    nextRun() {
      return null;
    },
    queueSnapshot() {
      return [];
    },
    engineCreate: () => engine,
    taskStatus: () => engine.status,
    submit: () => {
      engine.status = CODES.STATUS_RUNNING;
      return run;
    },
    continueTask: () => {
      throw new Error('must not continue');
    },
    decide(currentRun, callId, decisionCode) {
      decisions.push({ run: currentRun, callId, decisionCode });
      phase = 'decided';
    },
    cancel() {
      throw new Error('must not cancel');
    },
    pollEvent() {
      if (phase === 'confirm') {
        phase = 'waiting';
        return {
          code: CODES.POLL_OK,
          bytes: envelope('need_confirm', {
            call_id: 'call-1',
            tool: 'write_file',
            args: { path: 'a.txt' },
          }),
        };
      }
      if (phase === 'waiting') {
        return { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) };
      }
      if (phase === 'decided') {
        phase = 'done';
        engine.status = CODES.STATUS_DONE;
        return { code: CODES.POLL_OK, bytes: envelope('done', { answer: 'ok', turns: 1 }) };
      }
      return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
    },
    runDestroy() {},
    engineDestroy() {},
  };

  session = new Session({
    binding,
    configJson: '{}',
    pollIntervalMs: 1,
    onEvent: (event) => {
      events.push(event);
      if (event.event.type === 'need_confirm') {
        session.decide(event.event.call_id, 'approve');
      }
    },
  });
  session.open();
  await session.startTurn('write');

  assert.deepEqual(
    decisions.map(({ callId, decisionCode }) => ({ callId, decisionCode })),
    [{ callId: 'call-1', decisionCode: CODES.DECISION_APPROVE }],
  );
  assert.deepEqual(
    events.map((event) => event.event.type),
    ['need_confirm', 'done'],
  );
  assert.equal(session.snapshot().phase, 'idle');
});

test('cancel only signals; drive keeps polling until cancelled and CLOSED', async () => {
  const events = [];
  const engine = { id: 1, status: CODES.STATUS_IDLE };
  let cancelled = false;
  let phase = 'empty';

  const binding = {
    nextRun() {
      return null;
    },
    queueSnapshot() {
      return [];
    },
    engineCreate: () => engine,
    taskStatus: () => engine.status,
    submit: () => {
      engine.status = CODES.STATUS_RUNNING;
      return { id: 1 };
    },
    continueTask: () => {
      throw new Error('must not continue');
    },
    cancel() {
      cancelled = true;
    },
    decide: () => {
      throw new Error('must not decide');
    },
    pollEvent() {
      if (cancelled && phase === 'empty') {
        phase = 'error';
        engine.status = CODES.STATUS_CANCELLED;
        return { code: CODES.POLL_OK, bytes: envelope('error', { message: 'run cancelled' }) };
      }
      if (phase === 'error') {
        phase = 'closed';
        return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
      }
      return { code: CODES.POLL_EMPTY, bytes: Buffer.alloc(0) };
    },
    runDestroy() {},
    engineDestroy() {},
  };

  const session = new Session({
    binding,
    configJson: '{}',
    pollIntervalMs: 1,
    onEvent: (event) => events.push(event),
  });
  session.open();
  const turn = session.startTurn('long task');
  await waitFor(() => session.snapshot().phase === 'running');
  session.cancel();
  await turn;

  assert.equal(cancelled, true);
  assert.deepEqual(
    events.map((event) => event.event.type),
    ['error'],
  );
  assert.equal(events[0].event.message, 'run cancelled');
  assert.equal(session.snapshot().phase, 'idle');
  assert.equal(session.snapshot().status, CODES.STATUS_CANCELLED);
});
