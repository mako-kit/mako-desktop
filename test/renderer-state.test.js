'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let conversationReducer;
let initialConversationState;

test.before(async () => {
  const module = await import(
    pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'state', 'conversation.mjs')).href
  );
  conversationReducer = module.conversationReducer;
  initialConversationState = module.initialConversationState;
});

function reduce(actions) {
  return actions.reduce(conversationReducer, initialConversationState);
}

function event(type, body) {
  return { type: 'event', envelope: { event: { type, ...body } } };
}

test('action_request and need_confirm merge into one confirm card', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('action_request', { call_id: 'call-1', tool: 'read_file', args: { path: 'a.txt' } }),
  ]);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].kind, 'action');

  state = conversationReducer(
    state,
    event('need_confirm', { call_id: 'call-1', tool: 'read_file', args: { path: 'a.txt' } }),
  );
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].kind, 'confirm');
  assert.equal(state.items[0].callId, 'call-1');
  assert.equal(state.items[0].disabled, false);
});

test('a late action_request never downgrades a confirm card', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('need_confirm', { call_id: 'call-1', tool: 'read_file', args: { path: 'a.txt' } }),
    event('action_request', { call_id: 'call-1', tool: 'read_file', args: { path: 'b.txt' } }),
  ]);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].kind, 'confirm');
  assert.deepEqual(state.items[0].args, { path: 'b.txt' });
});

test('confirm cards lock permanently once the run stops', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('need_confirm', { call_id: 'call-1', tool: 'read_file', args: {} }),
  ]);
  assert.equal(state.items[0].disabled, false);

  state = conversationReducer(state, { type: 'state', state: { phase: 'idle' } });
  assert.equal(state.items[0].disabled, true);

  state = conversationReducer(state, { type: 'state', state: { phase: 'running' } });
  assert.equal(state.items[0].disabled, true);

  state = conversationReducer(
    state,
    event('need_confirm', { call_id: 'call-2', tool: 'write_file', args: {} }),
  );
  assert.equal(state.items[1].disabled, false);
});

test('done.answer is not duplicated after the same text event', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('text', { text: 'final answer' }),
    event('done', { answer: 'final answer', turns: 1 }),
  ]);
  assert.deepEqual(
    state.items.map((item) => item.kind),
    ['assistant', 'done'],
  );
  assert.equal(state.lastAssistantText, 'final answer');
});

test('text_delta accumulates a streaming preview and text promotes it once', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'text_delta', text: 'Hel' } } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'text_delta', text: 'lo' } } },
  ]);
  assert.equal(state.streaming.text, 'Hello');
  assert.equal(state.loading.visible, false);
  assert.deepEqual(state.items, []);

  state = conversationReducer(
    state,
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'text', text: 'Hello' } } },
  );
  assert.equal(state.streaming.text, '');
  assert.deepEqual(
    state.items.map((item) => [item.kind, item.text]),
    [['assistant', 'Hello']],
  );
});

test('stream_reset clears only the preview and keeps waiting visible', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'text_delta', text: 'partial' } } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'stream_reset' } } },
  ]);
  assert.equal(state.streaming.text, '');
  assert.equal(state.loading.visible, true);
  assert.deepEqual(state.items, []);
});

test('a new run does not inherit the previous streaming preview', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'text_delta', text: 'old' } } },
    { type: 'event', envelope: { run_id: 'run-2', event: { type: 'text_delta', text: 'new' } } },
  ]);
  assert.deepEqual(state.streaming, { runId: 'run-2', text: 'new' });
});

test('done.answer drains the streaming preview without duplicating final text', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'text_delta', text: 'final' } } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'text', text: 'final' } } },
    { type: 'event', envelope: { run_id: 'run-1', event: { type: 'done', answer: 'final', turns: 1 } } },
  ]);
  assert.equal(state.streaming.text, '');
  assert.deepEqual(
    state.items.map((item) => item.kind),
    ['assistant', 'done'],
  );
});

test('loading follows phase changes and the next event hides it', () => {
  let state = reduce([{ type: 'state', state: { phase: 'running' } }]);
  assert.equal(state.loading.visible, true);
  assert.equal(state.loading.label, '思考中…');

  state = conversationReducer(state, event('text', { text: 'hello' }));
  assert.equal(state.loading.visible, false);

  state = conversationReducer(state, { type: 'loading', label: '取消中…' });
  assert.equal(state.loading.visible, true);
  assert.equal(state.loading.label, '取消中…');
});

test('loading survives tool waits but yields to assistant text and confirmations', () => {
  let state = reduce([{ type: 'state', state: { phase: 'running' } }]);
  assert.equal(state.loading.visible, true);

  state = conversationReducer(
    state,
    event('action_request', { call_id: 'call-1', tool: 'read_file', args: {} }),
  );
  assert.equal(state.loading.visible, true);

  state = conversationReducer(
    state,
    event('action_result', { call_id: 'call-1', summary: 'ok' }),
  );
  assert.equal(state.loading.visible, true);

  state = conversationReducer(state, event('text', { text: 'partial answer' }));
  assert.equal(state.loading.visible, false);

  state = conversationReducer(
    state,
    event('action_result', { call_id: 'call-2', summary: 'tool done' }),
  );
  assert.equal(state.loading.visible, true);

  state = conversationReducer(
    state,
    event('need_confirm', { call_id: 'call-3', tool: 'write_file', args: {} }),
  );
  assert.equal(state.loading.visible, false);

  state = conversationReducer(state, event('done', { answer: '', turns: 1 }));
  assert.equal(state.loading.visible, false);
});

test('a fatal notice fills the fatal panel message', () => {
  let state = reduce([{ type: 'state', state: { phase: 'fatal' } }]);
  state = conversationReducer(state, { type: 'notice', message: 'engine failed' });
  assert.equal(state.fatalMessage, 'engine failed');
  assert.equal(state.items.at(-1).kind, 'notice');
});

test('user messages keep attached image thumbnails but never paths or tokens', () => {
  const state = reduce([
    {
      type: 'user',
      text: 'look at this',
      images: [{ token: 'secret-token', name: 'a.png', thumbnail: 'data:image/png;base64,AA', size: 3 }],
    },
  ]);
  assert.deepEqual(state.items[0].images, [{ name: 'a.png', thumbnail: 'data:image/png;base64,AA' }]);
  assert.equal(JSON.stringify(state).includes('secret-token'), false);
});

test('switching sessions clears the conversation and explains the missing history', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'idle' } },
    { type: 'user', text: 'old session text' },
    { type: 'session-switched', sessionId: 's-2' },
  ]);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].kind, 'notice');
  assert.match(state.items[0].message, /历史暂不可显示/);
  assert.equal(state.phase, 'idle');
});

test('steer outcomes render distinctly: injected bubble, queued notice, rejected notice', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    { type: 'steer', outcome: 'injected', text: 'focus on tests' },
    { type: 'steer', outcome: 'queued', text: 'late', id: '3' },
    { type: 'steer', outcome: 'rejected', text: 'x', message: 'run finished' },
  ]);
  assert.deepEqual(
    state.items.map((item) => [item.kind, item.steer || item.message || item.text]),
    [
      ['user', 'injected'],
      ['notice', '回合已结束，已转入队列 #3'],
      ['notice', '未能插入：run finished'],
    ],
  );
});

test('a run started from the queue shows the queued goal as a tagged user bubble', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    { type: 'run-started', goal: 'follow up' },
  ]);
  assert.equal(state.items[0].kind, 'user');
  assert.equal(state.items[0].source, 'queue');
  assert.equal(state.items[0].text, 'follow up');
  assert.equal(state.loading.visible, true);
});

test('a tool result carries the tool name of its call and the recorded decision', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('need_confirm', { call_id: 'c1', tool: 'write_file', args: { path: 'a' } }),
    { type: 'decide', callId: 'c1', decision: 'reject' },
    event('action_result', { call_id: 'c1', is_error: true, summary: 'user rejected' }),
  ]);
  const confirm = state.items.find((item) => item.kind === 'confirm');
  assert.equal(confirm.decision, 'reject');
  assert.equal(confirm.disabled, true);
  const result = state.items.find((item) => item.kind === 'result');
  assert.equal(result.tool, 'write_file');
  assert.equal(result.isError, true);
});
