'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let conversationReducer;
let initialConversationState;
let conversationRows;
let errors;

test.before(async () => {
  const module = await import(
    pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'state', 'conversation.mjs')).href
  );
  conversationReducer = module.conversationReducer;
  initialConversationState = module.initialConversationState;
  conversationRows = module.conversationRows;
  errors = await import(
    pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'lib', 'errors.mjs')).href
  );
});

function reduce(actions) {
  return actions.reduce(conversationReducer, initialConversationState);
}

function event(type, body) {
  return { type: 'event', envelope: { event: { type, ...body } } };
}

test('active tool rows include inline approval and close independently of prose and artifacts', () => {
  const actions = [
    { type: 'state', state: { phase: 'running' } },
    event('action_request', { call_id: 'write', tool: 'write_file', args: { path: 'a' } }),
    event('need_confirm', { call_id: 'write', tool: 'write_file', args: { path: 'a' } }),
  ];
  const active = conversationRows(reduce(actions).items, true);
  assert.equal(active[0].closed, false);
  assert.equal(active[0].calls[0].item.kind, 'confirm');
  const link = '[产物](https://example.test/mesh.glb)';
  const finished = reduce([
    ...actions,
    { type: 'decide', callId: 'write', decision: 'approve' },
    event('action_result', { call_id: 'write', summary: 'saved' }),
    event('model_usage', { state: 'completed' }),
    event('text', { text: link }),
    event('done', { answer: link, turns: 1 }),
  ]);
  const [group, answer, done] = conversationRows(finished.items, true);
  assert.equal(group.closed, true);
  assert.equal(group.calls.length, 1);
  assert.equal(group.calls[0].result.summary, 'saved');
  assert.equal(answer.text, link);
  assert.equal(done.kind, 'done');
});

test('reused call IDs are scoped to the Core run in the process view', () => {
  const call = (runId, type, fields) => ({
    type: 'event',
    envelope: { run_id: runId, event: { type, call_id: 'same', ...fields } },
  });
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    call('first', 'need_confirm', { tool: 'write_file', args: { path: 'first' } }),
    { type: 'decide', runId: 'first', callId: 'same', decision: 'reject' },
    call('first', 'action_result', { summary: 'rejected', is_error: true }),
    event('done', { turns: 1 }),
    call('second', 'need_confirm', { tool: 'write_file', args: { path: 'second' } }),
    { type: 'decide', runId: 'first', callId: 'same', decision: 'reject' },
  ]);
  const [first, , second] = conversationRows(state.items, true);
  assert.equal(first.calls[0].result.summary, 'rejected');
  assert.equal(second.calls[0].item.disabled, false);
  assert.equal(second.calls[0].item.target, 'second');
});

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

test('startup state carries runtime issue fields and no detached fatal message', () => {
  let state = reduce([
    {
      type: 'state',
      state: {
        phase: 'fatal',
        runtimeState: 'needs-credential',
        runtimeStale: true,
        startupIssue: { kind: 'needs-credential', message: 'missing credential' },
      },
    },
  ]);
  assert.equal(state.runtimeState, 'needs-credential');
  assert.equal(state.runtimeStale, true);
  assert.deepEqual(state.startupIssue, {
    kind: 'needs-credential',
    message: 'missing credential',
  });
  state = conversationReducer(state, { type: 'notice', message: 'engine failed' });
  assert.deepEqual(
    state.items.map((item) => item.kind),
    ['notice'],
  );
  assert.equal('fatalMessage' in state, false);
});

test('K5 error fields enter reducer state untouched', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('error', {
      message: 'invalid credential',
      reason: 'auth_failed',
      retryable: false,
      http_status: 401,
    }),
  ]);
  const item = state.items.at(-1);
  assert.equal(item.kind, 'error');
  assert.equal(item.message, 'invalid credential');
  assert.equal(item.reason, 'auth_failed');
  assert.equal(item.retryable, false);
  assert.equal(item.httpStatus, 401);
  assert.equal(errors.hasStructuredError(item), true);
});

test('a structured error preserves an explicit null HTTP status', () => {
  const state = reduce([event('error', {
    message: 'endpoint unavailable',
    reason: 'endpoint_unreachable',
    retryable: true,
    http_status: null,
  })]);
  const item = state.items.at(-1);
  assert.equal(item.httpStatus, null);
  assert.equal(errors.hasStructuredError(item), true);
});

test('an old core error has no fabricated reason or HTTP status', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('error', { message: 'legacy failure' }),
  ]);
  const item = state.items.at(-1);
  assert.equal(item.kind, 'error');
  assert.equal(item.message, 'legacy failure');
  assert.equal('reason' in item, false);
  assert.equal('retryable' in item, false);
  assert.equal('httpStatus' in item, false);
  assert.equal(errors.hasStructuredError(item), false);
});

test('K5 result error_reason enters reducer state without guessing', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('need_confirm', { call_id: 'c1', tool: 'write_file', args: {} }),
    event('action_result', {
      call_id: 'c1',
      is_error: true,
      summary: 'write failed',
      error_reason: 'tool_failed',
    }),
  ]);
  const result = state.items.find((item) => item.kind === 'result');
  assert.equal(result.errorReason, 'tool_failed');
  assert.equal(result.isError, true);
});

test('an old core result has no errorReason field', () => {
  const state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('action_result', { call_id: 'c1', is_error: true, summary: 'write failed' }),
  ]);
  const result = state.items.find((item) => item.kind === 'result');
  assert.equal('errorReason' in result, false);
  assert.equal(result.summary, 'write failed');
});

test('error action layout follows reason family and retryable', () => {
  assert.deepEqual(errors.errorActionLayout('auth_failed', false), {
    primary: 'config',
    retryDisabled: true,
  });
  assert.deepEqual(errors.errorActionLayout('rate_limited', undefined), {
    primary: 'retry',
    retryDisabled: false,
  });
  assert.deepEqual(errors.errorActionLayout(undefined, undefined), {
    primary: 'retry',
    retryDisabled: false,
  });
  assert.deepEqual(errors.errorActionLayout('rate_limited', false), {
    primary: 'retry',
    retryDisabled: true,
  });
});

test('an unclassified HTTP 404 points to the endpoint configuration without parsing text', () => {
  assert.equal(errors.errorReasonLabel('internal', 404), '接口路径或资源不存在');
  assert.deepEqual(errors.errorActionLayout('internal', false, 404), {
    primary: 'config',
    retryDisabled: true,
  });
});

test('startup action layout makes retry primary for read-only config failures', () => {
  assert.deepEqual(errors.startupActionLayout('config-fatal', 'config-fatal'), {
    primary: 'retry',
    retryDisabled: false,
  });
  assert.deepEqual(errors.startupActionLayout('needs-credential', 'needs-credential'), {
    primary: 'config',
    retryDisabled: false,
  });
  assert.deepEqual(errors.startupActionLayout('runtime-fatal', 'auth_failed', false), {
    primary: 'config',
    retryDisabled: true,
  });
  assert.deepEqual(errors.startupActionLayout('runtime-fatal', 'rate_limited'), {
    primary: 'retry',
    retryDisabled: false,
  });
});

test('error reason labels cover K5 and keep unknown enums unchanged', () => {
  assert.equal(errors.errorReasonLabel('missing_key'), '未配置密钥');
  assert.equal(errors.errorReasonLabel('context_length_exceeded'), '上下文超出上限');
  assert.equal(errors.errorReasonLabel('future_reason'), 'future_reason');
  assert.equal(errors.errorReasonLabel(''), '');
  assert.equal(errors.connectionKindLabel('auth_failed'), '认证失败');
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

test('host-tool lifecycle adds type, target, real execution state, and full result', () => {
  let state = reduce([
    { type: 'state', state: { phase: 'running' } },
    event('action_request', {
      call_id: 'host-1',
      tool: 'mako__process__exec',
      args: { program: 'git', args: ['status'], cwd: '.', timeout_ms: 30000 },
    }),
    {
      type: 'host-tool-state',
      state: {
        call_id: 'host-1',
        request_id: 'request-1',
        tool: 'mako__process__exec',
        arguments: { program: 'git', args: ['status'], cwd: '.', timeout_ms: 30000 },
        state: 'running',
      },
    },
    {
      type: 'host-tool-state',
      state: {
        call_id: 'host-1',
        request_id: 'request-1',
        tool: 'mako__process__exec',
        arguments: { program: 'git', args: ['status'], cwd: '.', timeout_ms: 30000 },
        state: 'completed',
        result: { ok: true, content: { stdout: 'clean' }, summary: 'done', metadata: {} },
      },
    },
    event('action_result', { call_id: 'host-1', is_error: false, summary: 'done' }),
  ]);
  const action = state.items.find((item) => item.kind === 'action');
  const result = state.items.find((item) => item.kind === 'result');
  assert.equal(action.toolType, 'exec');
  assert.equal(action.toolTypeLabel, '执行');
  assert.equal(action.target, 'git status');
  assert.equal(action.hostState, 'completed');
  assert.equal(result.toolType, 'exec');
  assert.equal(result.target, 'git status');
  assert.equal(result.fullResult.content.stdout, 'clean');
});
