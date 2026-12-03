'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { inspectCoreLibrary, resolveCoreLibrary } = require('../src/runtime-paths');

const devRoots = ['/dev/a', '/dev/b'];

function existsOnly(...paths) {
  const set = new Set(paths.map((item) => path.resolve(item)));
  return (candidate) => set.has(path.resolve(candidate));
}

test('the environment override wins over packaged resources and dev builds', () => {
  const result = resolveCoreLibrary({
    env: { MAKO_CORE_LIB: '/custom/libmako_core.dylib' },
    platform: 'darwin',
    resourcesPath: '/App/Resources',
    devRoots,
    exists: existsOnly(
      '/custom/libmako_core.dylib',
      '/App/Resources/mako/libmako_core.dylib',
      '/dev/a/libmako_core.dylib',
    ),
  });
  assert.equal(result.path, path.resolve('/custom/libmako_core.dylib'));
  assert.deepEqual(result.tried, [path.resolve('/custom/libmako_core.dylib')]);
});

test('packaged resources are used before the development build', () => {
  const result = resolveCoreLibrary({
    env: {},
    platform: 'darwin',
    resourcesPath: '/App/Resources',
    devRoots,
    exists: existsOnly('/App/Resources/mako/libmako_core.dylib', '/dev/a/libmako_core.dylib'),
  });
  assert.equal(result.path, path.join('/App/Resources', 'mako', 'libmako_core.dylib'));
});

test('development roots are searched in order and every miss is reported', () => {
  const found = resolveCoreLibrary({
    env: {},
    platform: 'linux',
    resourcesPath: null,
    devRoots,
    exists: existsOnly('/dev/b/libmako_core.so'),
  });
  assert.equal(found.path, path.join('/dev/b', 'libmako_core.so'));
  assert.deepEqual(found.tried, [path.join('/dev/a', 'libmako_core.so'), path.join('/dev/b', 'libmako_core.so')]);

  const missing = resolveCoreLibrary({
    env: { MAKO_CORE_LIB: '/nowhere/libmako_core.so' },
    platform: 'linux',
    resourcesPath: '/App/Resources',
    devRoots,
    exists: () => false,
  });
  assert.equal(missing.path, null);
  assert.deepEqual(missing.tried, ['/nowhere/libmako_core.so', '/App/Resources/mako/libmako_core.so']);
});

test('a packaged app with a missing Core never uses the dev checkout', () => {
  const result = resolveCoreLibrary({
    env: {}, platform: 'darwin', resourcesPath: '/App/Resources', devRoots,
    exists: existsOnly('/dev/a/libmako_core.dylib'),
  });
  assert.equal(result.path, null);
  assert.deepEqual(result.tried, ['/App/Resources/mako/libmako_core.dylib']);
});

test('Core source identity requires the matching delivery bytes and target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-core-manifest-'));
  try {
    const library = path.join(dir, 'libmako_core.dylib');
    const manifest = path.join(dir, 'manifest.json');
    const data = 'test library bytes';
    const sha256 = createHash('sha256').update(data).digest('hex');
    const sourceCommit = 'a'.repeat(40);
    const options = { env: {}, platform: 'darwin', arch: 'arm64' };
    fs.writeFileSync(library, data);
    assert.equal(inspectCoreLibrary(library, options).sourceCommit, null);
    assert.throws(() => inspectCoreLibrary(library, { ...options, resourcesPath: dir }), /校验失败/);
    fs.writeFileSync(manifest, JSON.stringify({
      production_source_commit: sourceCommit,
      targets: [{ target: 'aarch64-apple-darwin', library: 'macos/arm64/libmako_core.dylib', sha256, bytes: data.length }],
    }));
    const info = inspectCoreLibrary(library, options);
    assert.equal(info.sha256, sha256);
    assert.equal(info.sourceCommit, sourceCommit);
    assert.throws(() => inspectCoreLibrary(library, { ...options, arch: 'x64' }), /与制品不符/);
    fs.writeFileSync(library, 'Test library bytes');
    assert.throws(() => inspectCoreLibrary(library, options), /SHA-256 与制品不符/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('platform file names follow the core build outputs', () => {
  const dll = resolveCoreLibrary({ env: {}, platform: 'win32', devRoots: ['C:/dev'], exists: () => true });
  assert.ok(dll.path.endsWith('mako_core.dll'));
  assert.throws(() => resolveCoreLibrary({ platform: 'aix', devRoots, exists: () => true }), /unsupported platform/);
});
