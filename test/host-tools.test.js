'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DesktopHostTools, TOOL_NAMES } = require('../src/host-tools');
const { NetworkFetch, isPublicAddress } = require('../src/host-tools/network-fetch');
const { ProcessExec } = require('../src/host-tools/process-exec');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-host-tools-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  return {
    root,
    workspace,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('manifest registers only capabilities enabled by host configuration', () => {
  const item = fixture();
  try {
    const filesOnly = new DesktopHostTools({ workspaceRoot: item.workspace });
    assert.deepEqual(filesOnly.toolNames, [
      TOOL_NAMES.LIST,
      TOOL_NAMES.READ,
      TOOL_NAMES.WRITE,
    ]);
    const all = new DesktopHostTools({
      workspaceRoot: item.workspace,
      allowedOrigins: ['https://example.com'],
      execAllowlist: ['git'],
    });
    assert.deepEqual(all.toolNames, [
      TOOL_NAMES.LIST,
      TOOL_NAMES.READ,
      TOOL_NAMES.WRITE,
      TOOL_NAMES.FETCH,
      TOOL_NAMES.EXEC,
    ]);
    assert.equal(all.manifest.tools.find((tool) => tool.name === TOOL_NAMES.EXEC).effect, 'side_effect');
  } finally {
    item.cleanup();
  }
});

test('file tools list, read, atomically write, and reject stale hashes', async () => {
  const item = fixture();
  fs.writeFileSync(path.join(item.workspace, 'note.txt'), 'one\ntwo\nthree');
  const tools = new DesktopHostTools({ workspaceRoot: item.workspace });
  const signal = new AbortController().signal;
  try {
    const listed = await tools.execute({
      tool: TOOL_NAMES.LIST,
      arguments: { path: '.' },
    }, signal);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.content.entries.map((entry) => entry.path), ['note.txt']);

    const read = await tools.execute({
      tool: TOOL_NAMES.READ,
      arguments: { path: 'note.txt', start_line: 2, max_lines: 1 },
    }, signal);
    assert.equal(read.ok, true);
    assert.equal(read.content.text, 'two');
    assert.equal(read.content.truncated, true);
    assert.match(read.content.sha256, /^[0-9a-f]{64}$/);

    const written = await tools.execute({
      tool: TOOL_NAMES.WRITE,
      arguments: {
        path: 'note.txt',
        content: 'updated',
        expected_sha256: read.content.sha256,
      },
    }, signal);
    assert.equal(written.ok, true);
    assert.equal(written.content.created, false);
    assert.equal(fs.readFileSync(path.join(item.workspace, 'note.txt'), 'utf8'), 'updated');

    const stale = await tools.execute({
      tool: TOOL_NAMES.WRITE,
      arguments: {
        path: 'note.txt',
        content: 'lost update',
        expected_sha256: read.content.sha256,
      },
    }, signal);
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'conflict');

    const created = await tools.execute({
      tool: TOOL_NAMES.WRITE,
      arguments: { path: 'new.txt', content: 'new', expected_sha256: null },
    }, signal);
    assert.equal(created.ok, true);
    assert.equal(created.content.created, true);
  } finally {
    item.cleanup();
  }
});

test('file tools reject traversal, credential directories, final symlinks, and oversized text', async (t) => {
  const item = fixture();
  const outside = path.join(item.root, 'outside.txt');
  const outsideDir = path.join(item.root, 'outside-dir');
  fs.writeFileSync(outside, 'secret');
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');
  fs.mkdirSync(path.join(item.workspace, '.ssh'));
  fs.writeFileSync(path.join(item.workspace, '.ssh', 'id'), 'secret');
  fs.writeFileSync(path.join(item.workspace, 'large.txt'), Buffer.alloc(256 * 1024 + 1, 97));
  try {
    fs.symlinkSync(outside, path.join(item.workspace, 'link.txt'));
    fs.symlinkSync(
      outsideDir,
      path.join(item.workspace, 'escape-dir'),
      process.platform === 'win32' ? 'junction' : undefined,
    );
    fs.symlinkSync(
      path.join(item.workspace, '.ssh'),
      path.join(item.workspace, 'credential-link'),
      process.platform === 'win32' ? 'junction' : undefined,
    );
  } catch (error) {
    if (process.platform === 'win32') t.skip(`symlink unavailable: ${error.message}`);
  }
  const tools = new DesktopHostTools({ workspaceRoot: item.workspace });
  const read = (target) => tools.execute({
    tool: TOOL_NAMES.READ,
    arguments: { path: target },
  }, new AbortController().signal);
  try {
    for (const target of [
      '../outside.txt',
      'C:/outside.txt',
      '.ssh/id',
      '.SSH/id',
      'credential-link/id',
      'escape-dir/secret.txt',
      'link.txt',
    ]) {
      const result = await read(target);
      assert.equal(result.ok, false, target);
      assert.equal(result.error.code, 'permission_denied', target);
    }
    const large = await read('large.txt');
    assert.equal(large.ok, false);
    assert.equal(large.error.code, 'invalid_arguments');
    const escapedWrite = await tools.execute({
      tool: TOOL_NAMES.WRITE,
      arguments: { path: 'escape-dir/new.txt', content: 'bad', expected_sha256: null },
    }, new AbortController().signal);
    assert.equal(escapedWrite.ok, false);
    assert.equal(escapedWrite.error.code, 'permission_denied');
  } finally {
    item.cleanup();
  }
});

test('file tools reject task storage even when it is nested inside the workspace', async () => {
  const item = fixture();
  const taskdir = path.join(item.workspace, 'task-storage');
  fs.mkdirSync(taskdir);
  fs.writeFileSync(path.join(taskdir, 'memo.json'), 'private');
  const tools = new DesktopHostTools({
    workspaceRoot: item.workspace,
    deniedRoots: [taskdir],
  });
  try {
    const read = await tools.execute({
      tool: TOOL_NAMES.READ,
      arguments: { path: 'task-storage/memo.json' },
    }, new AbortController().signal);
    assert.equal(read.ok, false);
    assert.equal(read.error.code, 'permission_denied');

    const write = await tools.execute({
      tool: TOOL_NAMES.WRITE,
      arguments: { path: 'task-storage/new.json', content: '{}', expected_sha256: null },
    }, new AbortController().signal);
    assert.equal(write.ok, false);
    assert.equal(write.error.code, 'permission_denied');
  } finally {
    item.cleanup();
  }
});

test('network tool accepts only an allowlisted origin and revalidates redirects', async () => {
  const origin = 'https://example.com';
  const item = fixture();
  const tools = new DesktopHostTools({
    workspaceRoot: item.workspace,
    allowedOrigins: [origin],
    networkOptions: {
      requestImpl: async (url) =>
        url.pathname === '/redirect'
          ? { redirect: `${origin}/data` }
          : { status: 200, contentType: 'application/json', body: '{"ok":true}' },
    },
  });
  try {
    const result = await tools.execute({
      tool: TOOL_NAMES.FETCH,
      arguments: { url: `${origin}/redirect` },
    }, new AbortController().signal);
    assert.equal(result.ok, true);
    assert.equal(result.content.status, 200);
    assert.equal(result.content.body, '{"ok":true}');
    assert.equal(result.content.url, `${origin}/data`);
  } finally {
    item.cleanup();
  }
});

test('network address policy rejects private, loopback, reserved, and documentation ranges', () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '169.254.1.1',
    '192.0.2.1',
    '192.88.99.1',
    '::1',
    'fc00::1',
    '2001::1',
    '2001:db8::1',
    '2002::1',
    '3fff::1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('process tool uses an allowlisted basename, no shell, bounded cwd, and minimal env', async () => {
  const item = fixture();
  const program = path.basename(process.execPath);
  const tools = new DesktopHostTools({
    workspaceRoot: item.workspace,
    execAllowlist: [program],
    processOptions: { env: { PATH: path.dirname(process.execPath), SECRET_TOKEN: 'must-not-leak' } },
  });
  try {
    const result = await tools.execute({
      tool: TOOL_NAMES.EXEC,
      arguments: {
        program,
        args: ['-e', 'process.stdout.write(`${process.cwd()}|${process.env.SECRET_TOKEN || "clean"}`)'],
        cwd: '.',
        timeout_ms: 5000,
      },
    }, new AbortController().signal);
    assert.equal(result.ok, true);
    assert.equal(result.content.stdout, `${fs.realpathSync(item.workspace)}|clean`);

    const denied = await tools.execute({
      tool: TOOL_NAMES.EXEC,
      arguments: { program: 'sh', args: ['-c', 'echo bad'], cwd: '.', timeout_ms: 1000 },
    }, new AbortController().signal);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'permission_denied');
  } finally {
    item.cleanup();
  }
});

test('network cancellation during DNS never starts an HTTP request', async () => {
  let releaseLookup;
  const lookup = new Promise((resolve) => { releaseLookup = resolve; });
  const network = new NetworkFetch({
    allowedOrigins: ['https://example.com'],
    lookup: () => lookup,
  });
  const controller = new AbortController();
  const pending = network.fetch({ url: 'https://example.com/data' }, controller.signal);
  controller.abort();
  releaseLookup([{ address: '93.184.216.34', family: 4 }]);
  await assert.rejects(pending, (error) => error.code === 'cancelled');
});

test('process cancellation during cwd resolution never spawns a child', async () => {
  let releaseDirectory;
  const directory = new Promise((resolve) => { releaseDirectory = resolve; });
  let spawned = false;
  const program = path.basename(process.execPath);
  const executor = new ProcessExec({
    workspaceFiles: { directory: () => directory },
    allowlist: [program],
    env: { PATH: path.dirname(process.execPath) },
    spawnImpl: () => {
      spawned = true;
      throw new Error('must not spawn');
    },
  });
  const controller = new AbortController();
  const pending = executor.exec({
    program,
    args: [],
    cwd: '.',
    timeout_ms: 1000,
  }, controller.signal);
  controller.abort();
  releaseDirectory({ real: process.cwd() });
  await assert.rejects(pending, (error) => error.code === 'cancelled');
  assert.equal(spawned, false);
});
