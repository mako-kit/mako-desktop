'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('every first-mount subscriber receives startup messages, not just the first one', async () => {
  let push;
  globalThis.window = { mako: { onMessage: (callback) => { push = callback; } } };
  const bridge = await import(
    pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'lib', 'message-bridge.js')).href
  );
  bridge.startMessageBridge();
  push({ type: 'sessions' });
  push({ type: 'diagnostic', code: 'worker-missing' });

  const first = [];
  const second = [];
  bridge.subscribeMessages((message) => first.push(message.type));
  push({ type: 'state' });
  bridge.subscribeMessages((message) => second.push(message.type));

  assert.deepEqual(first, ['sessions', 'diagnostic', 'state']);
  assert.deepEqual(second, ['sessions', 'diagnostic', 'state']);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const late = [];
  bridge.subscribeMessages((message) => late.push(message.type));
  push({ type: 'event' });
  assert.deepEqual(late, ['event']);
  assert.deepEqual(first.at(-1), 'event');
  delete globalThis.window;
});
