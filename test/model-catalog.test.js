'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchModelCatalog, MAX_BODY_BYTES } = require('../src/model-catalog');

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test('GET /models uses bearer auth, de-duplicates ids, and preserves provider order', async () => {
  const calls = [];
  const result = await fetchModelCatalog({
    baseUrl: 'https://api.example/v1/',
    apiKey: 'catalog-secret',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, {
        object: 'list',
        data: [{ id: 'b' }, { id: 'a' }, { id: 'b' }, { id: '' }],
      });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, ['b', 'a']);
  assert.match(result.warnings[0], /重复/);
  assert.equal(calls[0].url, 'https://api.example/v1/models');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer catalog-secret');
  assert.equal('body' in calls[0].options, false);
});

test('a complete chat endpoint uses the sibling models endpoint', async () => {
  let requestedUrl = '';
  const result = await fetchModelCatalog({
    baseUrl: 'https://api.example/v1/chat/completions/',
    apiKey: 'catalog-secret',
    fetchImpl: async (url) => {
      requestedUrl = url;
      return response(200, { object: 'list', data: [] });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(requestedUrl, 'https://api.example/v1/models');
});

test('invalid URL components are rejected before a model-list request without echoing them', async () => {
  for (const baseUrl of [
    'https://private-user:private-password@api.example/v1',
    'https://api.example/v1?private-query',
    'https://api.example/v1?',
    'https://api.example/v1#private-fragment',
    'https://api.example/v1#',
  ]) {
    let called = false;
    const result = await fetchModelCatalog({
      baseUrl,
      apiKey: 'catalog-secret',
      fetchImpl: async () => {
        called = true;
      },
    });
    assert.equal(result.ok, false);
    assert.equal(called, false);
    assert.equal(result.message.includes('private-'), false);
  }
});

test('missing key never performs a request', async () => {
  let called = false;
  const result = await fetchModelCatalog({
    baseUrl: 'https://api.example/v1',
    apiKey: '',
    fetchImpl: async () => {
      called = true;
    },
  });
  assert.equal(result.kind, 'missing_key');
  assert.equal(called, false);
});

test('unsupported, auth, empty, and invalid model-list responses stay recoverable', async () => {
  for (const [status, kind] of [[401, 'auth_failed'], [403, 'auth_failed'], [404, 'models_unsupported'], [405, 'models_unsupported'], [501, 'models_unsupported']]) {
    const result = await fetchModelCatalog({
      baseUrl: 'https://api.example/v1',
      apiKey: 'key',
      fetchImpl: async () => response(status, {}),
    });
    assert.equal(result.kind, kind);
  }
  const empty = await fetchModelCatalog({
    baseUrl: 'https://api.example/v1',
    apiKey: 'key',
    fetchImpl: async () => response(200, { data: [] }),
  });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.models, []);
  assert.match(empty.warnings[0], /手动输入/);

  const invalid = await fetchModelCatalog({
    baseUrl: 'https://api.example/v1',
    apiKey: 'key',
    fetchImpl: async () => response(200, { object: 'not-list', data: [] }),
  });
  assert.equal(invalid.kind, 'invalid_response');
});

test('model responses are cancelled once the streaming byte limit is exceeded', async () => {
  let cancelled = false;
  const result = await fetchModelCatalog({
    baseUrl: 'https://api.example/v1',
    apiKey: 'key',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: new Uint8Array(MAX_BODY_BYTES + 1) }),
          cancel: async () => { cancelled = true; },
        }),
      },
    }),
  });
  assert.equal(result.kind, 'invalid_response');
  assert.match(result.message, /过大/);
  assert.equal(cancelled, true);
});

test('the timeout remains active while the response body is streaming', async () => {
  const result = await fetchModelCatalog({
    baseUrl: 'https://api.example/v1',
    apiKey: 'key',
    timeoutMs: 5,
    fetchImpl: async (_url, options) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: () => new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            }, { once: true });
          }),
        }),
      },
    }),
  });
  assert.equal(result.kind, 'timeout');
});
