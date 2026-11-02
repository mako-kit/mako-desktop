'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Session } = require('../src/session');
const { CODES } = require('../src/binding');
const { waitFor } = require('./fake-model-server');

function envelope(type, body) {
  return Buffer.from(JSON.stringify({ run_id: 'run', seq: 1, event: { type, ...body } }));
}

test('a RUNNING status reports needs-resume and does not start a new run', async () => {
  const calls = [];
  const notices = [];
  const engine = { id: 1, status: CODES.STATUS_RUNNING };
  const binding = {
    nextRun() {
      return null;
    },
    queueSnapshot() {
      return [];
    },
    engineCreate() {
      calls.push('engineCreate');
      return engine;
    },
    taskStatus() {
      calls.push('taskStatus');
      return engine.status;
    },
    submit() {
      calls.push('submit');
      throw new Error('must not submit');
    },
    continueTask() {
      calls.push('continueTask');
      throw new Error('must not continue');
    },
    engineDestroy() {},
    runDestroy() {},
    pollEvent() {
      throw new Error('must not poll');
    },
  };

  const session = new Session({
    binding,
    configJson: '{}',
    onNotice: (message) => notices.push(message),
  });
  session.open();
  await session.startTurn('hello');

  assert.equal(session.snapshot().phase, 'needs-resume');
  assert.equal(calls.includes('submit'), false);
  assert.equal(calls.includes('continueTask'), false);
  assert.match(notices.at(-1), /恢复/);
});

test('a failed status read destroys the engine created by open', () => {
  const calls = [];
  const engine = { id: 1 };
  const binding = {
    nextRun() {
      return null;
    },
    queueSnapshot() {
      return [];
    },
    engineCreate() {
      calls.push('engineCreate');
      return engine;
    },
    taskStatus() {
      calls.push('taskStatus');
      throw new Error('status failed');
    },
    engineDestroy(current) {
      calls.push(`engineDestroy:${current.id}`);
    },
  };

  const session = new Session({ binding, configJson: '{}' });
  assert.throws(() => session.open(), /status failed/);
  assert.deepEqual(calls, ['engineCreate', 'taskStatus', 'engineDestroy:1']);
  assert.equal(session.snapshot().phase, 'starting');
});

test('an abnormal CLOSED rebuilds the engine in contract order and resumes', async () => {
  const calls = [];
  const events = [];
  const oldEngine = { id: 1, status: CODES.STATUS_IDLE };
  const freshEngine = { id: 2, status: CODES.STATUS_RUNNING };
  const firstRun = { id: 1 };
  const secondRun = { id: 2 };
  let pollCount = 0;

  const binding = {
    nextRun() {
      return null;
    },
    queueSnapshot() {
      return [];
    },
    engineCreate() {
      const engine = calls.filter((call) => call === 'engineCreate:1').length === 0 ? oldEngine : freshEngine;
      calls.push(`engineCreate:${engine.id}`);
      return engine;
    },
    taskStatus(engine) {
      calls.push(`taskStatus:${engine.id}:${engine.status}`);
      return engine.status;
    },
    submit(engine) {
      calls.push(`submit:${engine.id}`);
      engine.status = CODES.STATUS_RUNNING;
      return firstRun;
    },
    continueTask() {
      throw new Error('must not continue');
    },
    resume(engine) {
      calls.push(`resume:${engine.id}`);
      return secondRun;
    },
    pollEvent(run) {
      calls.push(`poll:${run.id}`);
      pollCount += 1;
      if (run === firstRun) {
        return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
      }
      if (pollCount === 2) {
        freshEngine.status = CODES.STATUS_DONE;
        return {
          code: CODES.POLL_OK,
          bytes: envelope('done', { answer: 'recovered', turns: 1 }),
        };
      }
      return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
    },
    runDestroy(run) {
      calls.push(`runDestroy:${run.id}`);
    },
    engineDestroy(engine) {
      calls.push(`engineDestroy:${engine.id}`);
    },
  };

  const session = new Session({
    binding,
    configJson: '{}',
    pollIntervalMs: 1,
    onEvent: (event) => events.push(event),
  });
  session.open();
  await session.startTurn('go');

  const start = calls.indexOf('runDestroy:1');
  assert.deepEqual(calls.slice(start), [
    'runDestroy:1',
    'engineDestroy:1',
    'engineCreate:2',
    'taskStatus:2:1',
    'resume:2',
    'poll:2',
    'poll:2',
    'runDestroy:2',
    // drainQueue 判断是否还有 core 自动起的后续 run（队列空 + 非 RUNNING → 结束）。
    'taskStatus:2:2',
    'taskStatus:2:2',
  ]);
  assert.equal(events.at(-1).event.answer, 'recovered');
  assert.equal(session.snapshot().phase, 'idle');
  assert.equal(session.snapshot().status, CODES.STATUS_DONE);
});

test('a second abnormal CLOSED after recovery marks the engine fatal', async () => {
  const notices = [];
  const oldEngine = { id: 1, status: CODES.STATUS_IDLE };
  const freshEngine = { id: 2, status: CODES.STATUS_RUNNING };
  let createCount = 0;
  const binding = {
    nextRun() {
      return null;
    },
    queueSnapshot() {
      return [];
    },
    engineCreate() {
      createCount += 1;
      return createCount === 1 ? oldEngine : freshEngine;
    },
    taskStatus(engine) {
      return engine.status;
    },
    submit(engine) {
      engine.status = CODES.STATUS_RUNNING;
      return { id: 1 };
    },
    continueTask() {
      throw new Error('must not continue');
    },
    resume() {
      return { id: 2 };
    },
    pollEvent() {
      return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
    },
    runDestroy() {},
    engineDestroy() {},
  };

  const session = new Session({
    binding,
    configJson: '{}',
    pollIntervalMs: 1,
    onNotice: (message) => notices.push(message),
  });
  session.open();
  await session.startTurn('go');

  assert.equal(session.snapshot().phase, 'fatal');
  assert.match(notices.at(-1), /无法自动恢复/);
});

test('an unrecoverable poll failure never destroys an engine with a live run', async () => {
  const calls = [];
  const notices = [];
  const engine = { id: 1, status: CODES.STATUS_IDLE };
  const binding = {
    nextRun() {
      return null;
    },
    queueSnapshot() {
      return [];
    },
    engineCreate() {
      return engine;
    },
    taskStatus() {
      return engine.status;
    },
    submit() {
      engine.status = CODES.STATUS_RUNNING;
      return { id: 1 };
    },
    continueTask() {
      throw new Error('must not continue');
    },
    pollEvent() {
      throw new Error('poll failed');
    },
    cancel() {
      throw new Error('cancel failed');
    },
    runDestroy(run) {
      calls.push(`runDestroy:${run.id}`);
    },
    engineDestroy(current) {
      calls.push(`engineDestroy:${current.id}`);
    },
  };

  const session = new Session({
    binding,
    configJson: '{}',
    pollIntervalMs: 1,
    onNotice: (message) => notices.push(message),
  });
  session.open();
  await session.startTurn('go');

  assert.equal(session.snapshot().phase, 'fatal');
  assert.deepEqual(calls, []);
  assert.match(notices.at(-1), /未销毁 engine/);

  await session.startTurn('must not restart');
  assert.equal(session.dispose(), false);
  assert.deepEqual(calls, []);
  assert.match(notices.at(-1), /引擎不可用/);
});

test('shutdown cancels a live run, drains it, then destroys run and engine in order', async () => {
  const calls = [];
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
    submit() {
      engine.status = CODES.STATUS_RUNNING;
      return { id: 1 };
    },
    continueTask() {
      throw new Error('must not continue');
    },
    cancel(run) {
      calls.push(`cancel:${run.id}`);
      cancelled = true;
    },
    pollEvent(run) {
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
    runDestroy(run) {
      calls.push(`runDestroy:${run.id}`);
    },
    engineDestroy(current) {
      calls.push(`engineDestroy:${current.id}`);
    },
  };

  const session = new Session({ binding, configJson: '{}', pollIntervalMs: 1 });
  session.open();
  const turn = session.startTurn('long task');
  await waitFor(() => session.snapshot().phase === 'running');

  const released = await session.shutdown({ timeoutMs: 1000 });
  await turn;

  assert.equal(released, true);
  assert.deepEqual(calls, ['cancel:1', 'runDestroy:1', 'engineDestroy:1']);
  assert.equal(session.engine, null);
});
