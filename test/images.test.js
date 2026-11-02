'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ImageTokens, mimeForPath } = require('../src/images');

test('only tokens issued by the picker resolve to image paths, once', () => {
  let counter = 0;
  const tokens = new ImageTokens({ randomId: () => `t${(counter += 1)}` });
  const a = tokens.register('/pics/a.PNG');
  const b = tokens.register('/pics/b.jpeg');
  assert.equal(a.mime, 'image/png');
  assert.equal(b.mime, 'image/jpeg');

  assert.deepEqual(tokens.take([a.token, b.token]), [
    { kind: 'path', path: '/pics/a.PNG', mime: 'image/png' },
    { kind: 'path', path: '/pics/b.jpeg', mime: 'image/jpeg' },
  ]);
  assert.throws(() => tokens.take([a.token]), /无效或已过期/);
});

test('a forged path or an unknown token rejects the whole submission', () => {
  const tokens = new ImageTokens({ randomId: () => 'known' });
  tokens.register('/pics/ok.png');
  assert.throws(() => tokens.take(['/etc/passwd']), /无效或已过期/);
  assert.throws(() => tokens.take(['known', 'other']), /无效或已过期/);
  // 整体拒绝时不消费合法 token。
  assert.equal(tokens.take(['known']).length, 1);
  assert.throws(() => tokens.take('known'), /格式无效/);
  assert.deepEqual(tokens.take(undefined), []);
});

test('mime is inferred from the extension and empty when unknown', () => {
  assert.equal(mimeForPath('/x/y.webp'), 'image/webp');
  assert.equal(mimeForPath('/x/y.gif'), 'image/gif');
  assert.equal(mimeForPath('/x/y.tiff'), '');
});
