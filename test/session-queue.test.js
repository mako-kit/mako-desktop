'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Session } = require('../src/session');
const { CODES, STEER_INJECTED } = require('../src/binding');

function envelope(type, body = {}) {
  return Buffer.from(JSON.stringify({ run_id: 'run', seq: 1, event: { type, ...body } }));
}

// 脚本化 fake：每个 run 依次吐出给定事件，然后 CLOSED；队列由测试直接操控。
function scriptedBinding({ status = CODES.STATUS_IDLE } = {}) {
  const calls = [];
  const state = { status, queue: [], autoRuns: [], nextId: 1n, steerResult: STEER_INJECTED };
  const makeRun = (name, events = [['done', { answer: name, turns: 1 }]]) => ({
    name,
    events: events.map(([type, body]) => envelope(type, body)),
  });
  const binding = {
    calls,
    state,
    makeRun,
    engineCreate() {
      calls.push('engineCreate');
      return { id: 'engine' };
    },
    engineDestroy() {
      calls.push('engineDestroy');
    },
    runDestroy(run) {
      calls.push(`runDestroy:${run.name}`);
    },
    taskStatus() {
      return state.status;
    },
    submit(_engine, goal) {
      calls.push(`submit:${goal}`);
      state.status = CODES.STATUS_DONE;
      return makeRun(goal);
    },
    continueTask(_engine, goal) {
      calls.push(`continueTask:${goal}`);
      return makeRun(goal);
    },
    submitInput(_engine, goal, images) {
      calls.push(`submitInput:${goal}:${images.length}`);
      state.status = CODES.STATUS_DONE;
      return makeRun(goal);
    },
    continueTaskInput(_engine, goal, images) {
      calls.push(`continueTaskInput:${goal}:${images.length}`);
      return makeRun(goal);
    },
    pollEvent(run) {
      const bytes = run.events.shift();
      if (bytes) {
        return { code: CODES.POLL_OK, bytes };
      }
      return { code: CODES.POLL_CLOSED, bytes: Buffer.alloc(0) };
    },
    steer(_run, text) {
      calls.push(`steer:${text}`);
      if (state.steerResult instanceof Error) {
        throw state.steerResult;
      }
      return state.steerResult;
    },
    enqueue(_engine, goal) {
      const id = state.nextId;
      state.nextId += 1n;
      state.queue.push({ id: Number(id), goal });
      calls.push(`enqueue:${goal}`);
      return id;
    },
    cancelQueued(_engine, id) {
      const index = state.queue.findIndex((item) => BigInt(item.id) === id);
      if (index < 0) {
        return false;
      }
      state.queue.splice(index, 1);
      return true;
    },
    queueSnapshot() {
      return state.queue.map((item) => ({ ...item }));
    },
    // 模拟 core：上一 run 终态后把队首排空为下一个 run。
    nextRun() {
      const head = state.queue.shift();
      if (!head) {
        return null;
      }
      calls.push(`nextRun:${head.goal}`);
      return makeRun(head.goal);
    },
  };
  return binding;
}

function openSession(binding, extra = {}) {
  const notices = [];
  const queues = [];
  const started = [];
  const session = new Session({
    binding,
    configJson: '{}',
    pollIntervalMs: 1,
    sleep: () => Promise.resolve(),
    onNotice: (message) => notices.push(message),
    onQueue: (items) => queues.push(items),
    onRunStarted: (info) => started.push(info),
    ...extra,
  });
  session.open();
  return { session, notices, queues, started };
}

test('a normal turn drains an empty queue without failure notices', async () => {
  const binding = scriptedBinding();
  const { session, notices } = openSession(binding);
  await session.startTurn('hello');
  assert.deepEqual(notices, []);
  assert.equal(session.snapshot().phase, 'idle');
});

test('images pick the v8 input entry points; no images keep the text entry points', async () => {
  const binding = scriptedBinding();
  const { session } = openSession(binding);
  const image = { kind: 'path', path: '/tmp/a.png', mime: 'image/png' };

  await session.startTurn('first', [image]);
  await session.startTurn('second', [image, image]);
  await session.startTurn('third');

  assert.ok(binding.calls.includes('submitInput:first:1'));
  assert.ok(binding.calls.includes('continueTaskInput:second:2'));
  assert.ok(binding.calls.includes('continueTask:third'));

  const fresh = scriptedBinding();
  const second = openSession(fresh).session;
  await second.startTurn('plain');
  assert.ok(fresh.calls.includes('submit:plain'));
});

test('steer reports injected, queued and rejected outcomes distinctly', () => {
  const binding = scriptedBinding();
  const { session, queues } = openSession(binding);

  assert.deepEqual(session.steer('x'), {
    outcome: 'rejected',
    message: '当前没有运行中的回合，可改用排队',
  });

  session.activeRun = binding.makeRun('live', []);
  binding.state.steerResult = STEER_INJECTED;
  assert.deepEqual(session.steer('focus on tests'), { outcome: 'injected' });

  binding.state.steerResult = 7n;
  binding.state.queue.push({ id: 7, goal: 'late' });
  assert.deepEqual(session.steer('late'), { outcome: 'queued', id: '7' });
  assert.deepEqual(queues.at(-1), [{ id: '7', goal: 'late' }]);

  binding.state.steerResult = new Error('mako_steer: run finished');
  assert.deepEqual(session.steer('again'), {
    outcome: 'rejected',
    message: 'mako_steer: run finished',
  });
  assert.deepEqual(session.steer('   '), { outcome: 'rejected', message: '内容为空' });
});

test('items queued while running continue automatically and report their goal', async () => {
  const binding = scriptedBinding();
  const { session, started, notices } = openSession(binding);

  const turn = session.startTurn('main');
  assert.equal(session.enqueue('follow up one').ok, true);
  assert.equal(session.enqueue('follow up two').ok, true);
  const cancelled = session.cancelQueued('2');
  assert.deepEqual(cancelled, { ok: true, removed: true });
  await turn;

  assert.deepEqual(
    binding.calls.filter((call) => call.startsWith('nextRun')),
    ['nextRun:follow up one'],
  );
  assert.deepEqual(started, [{ source: 'queue', id: '1', goal: 'follow up one' }]);
  assert.equal(binding.calls.includes('runDestroy:follow up one'), true);
  assert.deepEqual(notices, []);
  assert.equal(session.turnPromise, null);
});

test('enqueue while idle drives the follow-up run that core started', async () => {
  const binding = scriptedBinding({ status: CODES.STATUS_DONE });
  const { session, started } = openSession(binding);

  const result = session.enqueue('queued while idle');
  assert.deepEqual(result, { ok: true, id: '1' });
  await session.turnPromise;

  assert.deepEqual(started, [{ source: 'queue', id: '1', goal: 'queued while idle' }]);
  assert.equal(session.snapshot().phase, 'idle');
});

test('cancelling a missing queue item is reported as not removed', () => {
  const binding = scriptedBinding({ status: CODES.STATUS_DONE });
  const { session } = openSession(binding);
  assert.deepEqual(session.cancelQueued('99'), { ok: true, removed: false });
});

test('drainQueue keeps waiting while a submitted item has left the snapshot but its run is not ready yet', async () => {
  const binding = scriptedBinding();
  // 模拟 core 时间窗：队首已被取走（快照为空、status 非 RUNNING），前两次 next_run 仍为 EMPTY。
  let emptyPolls = 2;
  let taken = null;
  binding.nextRun = () => {
    if (!taken) {
      taken = binding.state.queue.shift() || null;
    }
    if (!taken) return null;
    if (emptyPolls > 0) {
      emptyPolls -= 1;
      return null;
    }
    const run = binding.makeRun(taken.goal);
    taken = null;
    return run;
  };
  const { session, started, notices } = openSession(binding);
  const turn = session.startTurn('main');
  session.enqueue('late follow up');
  await turn;
  assert.deepEqual(started, [{ source: 'queue', id: '1', goal: 'late follow up' }]);
  assert.deepEqual(notices, []);
});
