'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBinding, CODES } = require('../src/binding');
const { Session } = require('../src/session');
const { startFakeModel, textReply, toolReply, waitFor } = require('./fake-model-server');

process.env.MAKO_API_KEY = 'integration-test-key';

function makeWorkspace(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return { root, workspace, taskdir: path.join(root, 'task') };
}

function makeSession({ server, taskdir, workspace, onEvent = () => {} }) {
  const session = new Session({
    binding: createBinding(),
    config: {
      taskdir,
      workspace_root: workspace,
      base_url: server.baseUrl,
      model: 'fake',
      model_timeout_ms: 5000,
      decision_timeout_ms: 5000,
    },
    pollIntervalMs: 5,
    onEvent,
  });
  session.open();
  return session;
}

test('two turns continue through core with the prior assistant text in context', async () => {
  const server = await startFakeModel(({ index }) =>
    textReply(index === 0 ? 'reply one' : 'reply two'),
  );
  const paths = makeWorkspace('mako-two-turn-');
  const events = [];
  const session = makeSession({ ...paths, server, onEvent: (event) => events.push(event) });

  try {
    await session.startTurn('first');
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);
    await session.startTurn('second');
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);

    assert.equal(server.requests.length, 2);
    const secondMessages = JSON.stringify(server.requests[1].body.messages);
    assert.match(secondMessages, /first/);
    assert.match(secondMessages, /reply one/);
    assert.match(secondMessages, /second/);
    assert.equal(events.at(-1).event.type, 'done');
    assert.equal(events.at(-1).event.answer, 'reply two');
  } finally {
    session.dispose();
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

async function runConfirmCase(decision) {
  const server = await startFakeModel(({ index }) => {
    if (index === 0) {
      return toolReply('call-write', 'write_file', {
        path: 'confirmed.txt',
        content: 'written',
      });
    }
    return textReply('finished');
  });
  const paths = makeWorkspace(`mako-confirm-${decision}-`);
  const events = [];
  let session;
  session = makeSession({
    ...paths,
    server,
    onEvent: (event) => {
      events.push(event);
      if (event.event.type === 'need_confirm') {
        setTimeout(() => session.decide(event.event.call_id, decision), 0);
      }
    },
  });

  try {
    await session.startTurn('write a file');
    const types = events.map((event) => event.event.type);
    assert.ok(types.includes('need_confirm'));
    assert.ok(types.includes('action_result'));

    const result = events.find((event) => event.event.type === 'action_result').event;
    const target = path.join(paths.workspace, 'confirmed.txt');
    if (decision === 'approve') {
      assert.equal(result.is_error, false);
      assert.equal(fs.readFileSync(target, 'utf8'), 'written');
    } else {
      assert.equal(result.is_error, true);
      assert.equal(result.summary, 'rejected');
      assert.equal(fs.existsSync(target), false);
    }
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);
  } finally {
    session.dispose();
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
}

test('need_confirm approval executes the tool and rejection does not', async () => {
  await runConfirmCase('approve');
  await runConfirmCase('reject');
});

test('cancel drains to the cancelled terminal event and permits the next turn', async () => {
  const server = await startFakeModel(async ({ index }) => {
    if (index === 0) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return textReply('late reply');
    }
    return textReply('after cancel');
  });
  const paths = makeWorkspace('mako-cancel-');
  const events = [];
  const session = makeSession({ ...paths, server, onEvent: (event) => events.push(event) });

  try {
    const turn = session.startTurn('slow turn');
    await waitFor(() => server.requests.length === 1);
    session.cancel();
    await turn;

    const error = events.find((event) => event.event.type === 'error');
    assert.equal(error.event.message, 'run cancelled');
    assert.equal(events.some((event) => event.event.type === 'done'), false);
    assert.equal(session.snapshot().status, CODES.STATUS_CANCELLED);

    await session.startTurn('next turn');
    assert.equal(session.snapshot().status, CODES.STATUS_DONE);
    assert.equal(events.at(-1).event.answer, 'after cancel');
  } finally {
    session.dispose();
    await server.close();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});
