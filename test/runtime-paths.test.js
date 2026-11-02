'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolveCoreLibrary, resolveWorker } = require('../src/runtime-paths');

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
  const result = resolveWorker({
    env: {},
    platform: 'darwin',
    resourcesPath: '/App/Resources',
    devRoots,
    exists: existsOnly('/App/Resources/mako/mako-worker', '/dev/a/mako-worker'),
  });
  assert.equal(result.path, path.join('/App/Resources', 'mako', 'mako-worker'));
});

test('development roots are searched in order and every miss is reported', () => {
  const found = resolveWorker({
    env: {},
    platform: 'linux',
    resourcesPath: null,
    devRoots,
    exists: existsOnly('/dev/b/mako-worker'),
  });
  assert.equal(found.path, path.join('/dev/b', 'mako-worker'));
  assert.deepEqual(found.tried, [path.join('/dev/a', 'mako-worker'), path.join('/dev/b', 'mako-worker')]);

  const missing = resolveCoreLibrary({
    env: { MAKO_CORE_LIB: '/nowhere/libmako_core.so' },
    platform: 'linux',
    resourcesPath: '/App/Resources',
    devRoots,
    exists: () => false,
  });
  assert.equal(missing.path, null);
  assert.equal(missing.tried.length, 4);
});

test('platform file names follow the core build outputs', () => {
  const windows = resolveWorker({ env: {}, platform: 'win32', devRoots: ['C:/dev'], exists: () => true });
  assert.ok(windows.path.endsWith('mako-worker.exe'));
  const dll = resolveCoreLibrary({ env: {}, platform: 'win32', devRoots: ['C:/dev'], exists: () => true });
  assert.ok(dll.path.endsWith('mako_core.dll'));
  assert.throws(() => resolveCoreLibrary({ platform: 'aix', devRoots, exists: () => true }), /unsupported platform/);
});

test('a missing worker yields a diagnostic listing every tried path', () => {
  const { workerDiagnostic } = require('../src/runtime-paths');
  const missing = resolveWorker({ env: {}, platform: 'darwin', devRoots, exists: () => false });
  const diagnostic = workerDiagnostic(missing);
  assert.equal(diagnostic.code, 'worker-missing');
  assert.deepEqual(diagnostic.tried, missing.tried);
  assert.equal(workerDiagnostic({ path: '/w/mako-worker', tried: [] }), null);
});
