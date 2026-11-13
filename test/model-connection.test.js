'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_MESSAGE_CHARS,
  normalizeChatCompletionsUrl,
  testModelConnection,
} = require('../src/model-connection');
const { modelsUrl } = require('../src/provider-endpoints.mjs');

function response(status, body = '') {
  return {
    status,
    body: null,
    text: async () => body,
  };
}

test('normalizes chat completions URLs without guessing provider paths', () => {
  assert.equal(
    normalizeChatCompletionsUrl('http://127.0.0.1:1234/v1/'),
    'http://127.0.0.1:1234/v1/chat/completions',
  );
  assert.equal(
    normalizeChatCompletionsUrl('https://example.test/v1/chat/completions/'),
    'https://example.test/v1/chat/completions',
  );
  assert.throws(() => normalizeChatCompletionsUrl(''), /不能为空/);
  assert.throws(() => normalizeChatCompletionsUrl('ftp://example.test'), /http/);
  assert.throws(() => normalizeChatCompletionsUrl('not a url'), /合法 URL/);
  assert.throws(
    () => normalizeChatCompletionsUrl('https://user:password@example.test/v1'),
    /credentials/,
  );
  assert.throws(() => normalizeChatCompletionsUrl('https://example.test/v1?query'), /query/);
  assert.throws(() => normalizeChatCompletionsUrl('https://example.test/v1#fragment'), /fragment/);
});

test('gateway endpoints add one v1 segment while preserving prefixes and complete endpoints', () => {
  const cases = [
    ['https://gateway.example', 'https://gateway.example/v1/chat/completions', 'https://gateway.example/v1/models'],
    ['https://gateway.example/', 'https://gateway.example/v1/chat/completions', 'https://gateway.example/v1/models'],
    ['https://gateway.example/openai', 'https://gateway.example/openai/v1/chat/completions', 'https://gateway.example/openai/v1/models'],
    ['https://gateway.example/openai/v1', 'https://gateway.example/openai/v1/chat/completions', 'https://gateway.example/openai/v1/models'],
    ['https://gateway.example/openai/chat/completions/', 'https://gateway.example/openai/chat/completions', 'https://gateway.example/openai/models'],
  ];
  for (const [baseUrl, chatUrl, catalogUrl] of cases) {
    assert.equal(normalizeChatCompletionsUrl(baseUrl), chatUrl);
    assert.equal(modelsUrl(baseUrl), catalogUrl);
  }
});

test('sends only the minimal OpenAI-compatible request and no project context', async () => {
  let captured;
  const result = await testModelConnection({
    baseUrl: 'http://127.0.0.1:4321/v1/',
    model: ' fake-model ',
    apiKey: 'sk-fake-connect-1234',
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return response(200, 'provider body must not be echoed');
    },
  });

  assert.deepEqual(result, {
    ok: true,
    status: 200,
    kind: 'ok',
    message: '连接成功（HTTP 200）',
    durationMs: result.durationMs,
  });
  assert.equal(captured.url, 'http://127.0.0.1:4321/v1/chat/completions');
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.headers['Content-Type'], 'application/json');
  assert.equal(captured.options.headers.Authorization, 'Bearer sk-fake-connect-1234');
  assert.deepEqual(JSON.parse(captured.options.body), {
    model: 'fake-model',
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
  });
  const serialized = captured.options.body;
  for (const forbidden of ['workspace', 'TaskMemo', 'tools', 'history']) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('missing key returns before invoking fetch', async () => {
  let called = false;
  const result = await testModelConnection({
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'fake',
    apiKey: '   ',
    fetchImpl: async () => {
      called = true;
      return response(200);
    },
  });
  assert.equal(called, false);
  assert.deepEqual(result, {
    ok: false,
    status: null,
    kind: 'missing_key',
    message: '未配置 API key',
    durationMs: 0,
  });
});

test('classifies HTTP failures only from status codes', async () => {
  const cases = [
    [401, 'auth_failed'],
    [403, 'auth_failed'],
    [404, 'model_not_found'],
    [400, 'unsupported_param'],
    [422, 'unsupported_param'],
    [429, 'rate_limited'],
    [500, 'endpoint_unreachable'],
    [503, 'endpoint_unreachable'],
    [418, 'internal'],
  ];
  for (const [status, kind] of cases) {
    const result = await testModelConnection({
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'fake',
      apiKey: 'sk-fake',
      fetchImpl: async () => response(status, 'provider says maybe'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.equal(result.kind, kind);
  }
});

test('classifies timeout and connection failures without leaking the key', async () => {
  const timeout = await testModelConnection({
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'fake',
    apiKey: 'sk-timeout-secret',
    timeoutMs: 5,
    fetchImpl: (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted sk-timeout-secret');
          error.name = 'AbortError';
          reject(error);
        });
      }),
  });
  assert.equal(timeout.kind, 'timeout');
  assert.equal(timeout.status, null);
  assert.equal(timeout.message.includes('sk-timeout-secret'), false);

  const refused = await testModelConnection({
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'fake',
    apiKey: 'sk-refused-secret',
    fetchImpl: async () => {
      const error = new TypeError('fetch failed');
      error.cause = { code: 'ECONNREFUSED' };
      throw error;
    },
  });
  assert.equal(refused.kind, 'endpoint_unreachable');
  assert.equal(refused.message.includes('sk-refused-secret'), false);
});

test('redacts and truncates provider failure bodies to 512 characters', async () => {
  const key = 'sk-live-must-not-leak';
  const result = await testModelConnection({
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'fake',
    apiKey: key,
    fetchImpl: async () =>
      response(500, `Authorization: Bearer ${key}\n${key}\n${'x'.repeat(3000)}`),
  });
  assert.equal(result.kind, 'endpoint_unreachable');
  assert.ok(result.message.length <= MAX_MESSAGE_CHARS);
  assert.equal(result.message.includes(key), false);
  assert.match(result.message, /\[REDACTED\]/);
});
