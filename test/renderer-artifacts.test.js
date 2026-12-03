'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let artifactLinks;
let externalArtifactUrl;

test.before(async () => {
  ({ artifactLinks, externalArtifactUrl } = await import(
    pathToFileURL(
      path.join(__dirname, '..', 'src', 'renderer', 'lib', 'artifact-links.mjs'),
    ).href
  ));
});

test('image markdown and known 3D files become truthful artifact links', () => {
  const artifacts = artifactLinks([
    '![Final render](<https://cdn.example/result?id=42>)',
    '[Download mesh](https://cdn.example/assets/scene.GLB?token=fake)',
  ].join('\n\n'));
  assert.deepEqual(artifacts, [{
    kind: 'image',
    label: 'Final render',
    url: 'https://cdn.example/result?id=42',
    format: '',
    host: 'cdn.example',
  }, {
    kind: '3d',
    label: 'Download mesh',
    url: 'https://cdn.example/assets/scene.GLB?token=fake',
    format: 'GLB',
    host: 'cdn.example',
  }]);
});

test('bare image links are de-duplicated and ordinary links are left as text', () => {
  const artifacts = artifactLinks([
    'Preview: https://cdn.example/render.webp.',
    'Again: https://cdn.example/render.webp',
    'Docs: https://docs.example/guide',
    'Unsafe: https://user:secret@example.com/private.png',
  ].join('\n'));
  assert.deepEqual(artifacts, [{
    kind: 'image',
    label: 'render.webp',
    url: 'https://cdn.example/render.webp',
    format: 'WEBP',
    host: 'cdn.example',
  }]);
});

test('unknown response text never becomes a guessed artifact', () => {
  assert.deepEqual(artifactLinks('Meshy job complete: https://example.com/result/123'), []);
  assert.deepEqual(artifactLinks('data:image/png;base64,AAAA'), []);
});

test('the external artifact action only accepts HTTPS URLs without userinfo', () => {
  assert.equal(externalArtifactUrl('https://example.test/mesh.glb'), 'https://example.test/mesh.glb');
  for (const url of ['https://user:pass@example.test/mesh.glb', 'http://example.test/mesh.glb',
    'file:///tmp/mesh.glb', 'data:text/plain,example', 'app:example']) {
    assert.equal(externalArtifactUrl(url), null);
  }
});
