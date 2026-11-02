'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redact, truncate } = require('../src/redaction');

test('redacts a complete key everywhere without touching ordinary text', () => {
  const key = 'sk-live-secret-1234';
  const input = `before ${key} middle ${key} after`;
  const output = redact(input, [key]);
  assert.equal(output.includes(key), false);
  assert.match(output, /before \[REDACTED\] middle \[REDACTED\] after/);
  assert.equal(redact('ordinary text', [key]), 'ordinary text');
});

test('redacts authorization values and bearer tokens', () => {
  const output = redact(
    'Authorization: Bearer sk-a.b-c_1\nsecond Bearer another-token\nAuthorization: Basic abc123',
  );
  assert.equal(output.includes('sk-a.b-c_1'), false);
  assert.equal(output.includes('another-token'), false);
  assert.equal(output.includes('Basic abc123'), false);
  assert.match(output, /Authorization: \[REDACTED\]/);
  assert.match(output, /Bearer \[REDACTED\]/);
});

test('handles null, numbers and multiple secrets', () => {
  assert.equal(redact(null, ['x']), '');
  assert.equal(redact(42, ['4']), '[REDACTED]2');
  assert.equal(redact('a b', 'a'), '[REDACTED] b');
});

test('truncate enforces a fixed upper bound', () => {
  const output = truncate('x'.repeat(20), 8);
  assert.equal(output.length, 8);
  assert.equal(output, 'xxxxxxx…');
});
