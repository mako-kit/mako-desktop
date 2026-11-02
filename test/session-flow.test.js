'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Session } = require('../src/session');
const { CODES } = require('../src/binding');
const { waitFor } = require('./fake-model-server');

function envelope(type, body = {}) {
  return Buffer.from(JSON.stringify({ run_id: 'run', seq: 1, event: { type, ...body } }));
}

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
