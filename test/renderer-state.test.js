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
