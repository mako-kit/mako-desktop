'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  HostToolError,
  assertKeys,
  assertObject,
  throwIfAborted,
} = require('./errors');

const MAX_LIST_ENTRIES = 500;
const MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const CREDENTIAL_SEGMENTS = new Set(['.ssh', '.aws', '.mako']);

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function validateRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HostToolError('invalid_arguments', 'path must be a non-empty string');
  }
  if (value.includes('\0') || value.includes('\\') || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new HostToolError('permission_denied', 'path must be workspace-relative and use / separators');
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new HostToolError('permission_denied', 'path traversal is not allowed');
  }
  if (segments.some((segment) => CREDENTIAL_SEGMENTS.has(segment.toLowerCase()))) {
    throw new HostToolError('permission_denied', 'credential directories are not accessible');
  }
  const normalized = path.posix.normalize(value);
  return normalized === '.' ? [] : normalized.split('/').filter((segment) => segment && segment !== '.');
}

function containsCredentialSegment(target, root) {
  const relative = path.relative(root, target);
  return relative
    .split(path.sep)
    .some((segment) => CREDENTIAL_SEGMENTS.has(segment.toLowerCase()));
}

function mapFsError(error, operation) {
  if (error instanceof HostToolError) {
    return error;
  }
  if (error?.code === 'ENOENT') {
    return new HostToolError('unavailable', `${operation} target does not exist`);
  }
  if (error?.code === 'EACCES' || error?.code === 'EPERM') {
    return new HostToolError('permission_denied', `${operation} was denied`);
  }
  return new HostToolError('failed', `${operation} failed`);
}

class WorkspaceFiles {
  constructor(workspaceRoot, { deniedRoots = [] } = {}) {
    if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
      throw new Error('WorkspaceFiles requires workspaceRoot');
    }
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.deniedRoots = deniedRoots.map((root) => path.resolve(root));
  }

  async assertOutsideDenied(...targets) {
    for (const deniedRoot of this.deniedRoots) {
      const canonical = await fs.promises.realpath(deniedRoot).catch(() => deniedRoot);
      if (targets.some((target) => isInside(target, deniedRoot) || isInside(target, canonical))) {
        throw new HostToolError('permission_denied', 'task storage is not accessible');
      }
    }
  }

  async realWorkspace() {
    try {
      return await fs.promises.realpath(this.workspaceRoot);
    } catch (error) {
      throw mapFsError(error, 'workspace');
    }
  }

  candidate(relativePath) {
    return path.join(this.workspaceRoot, ...validateRelativePath(relativePath));
  }

  async existing(relativePath, expectedType = null) {
    const root = await this.realWorkspace();
    const candidate = this.candidate(relativePath);
    let direct;
    try {
      direct = await fs.promises.lstat(candidate);
    } catch (error) {
      throw mapFsError(error, 'file');
    }
    if (direct.isSymbolicLink()) {
      throw new HostToolError('permission_denied', 'final symlinks are not followed');
    }
    const real = await fs.promises.realpath(candidate);
    if (!isInside(real, root)) {
      throw new HostToolError('permission_denied', 'path escapes the workspace');
    }
    if (containsCredentialSegment(real, root)) {
      throw new HostToolError('permission_denied', 'credential directories are not accessible');
    }
    await this.assertOutsideDenied(candidate, real);
    if (expectedType === 'file' && !direct.isFile()) {
      throw new HostToolError('invalid_arguments', 'path is not a regular file');
    }
    if (expectedType === 'directory' && !direct.isDirectory()) {
      throw new HostToolError('invalid_arguments', 'path is not a directory');
    }
    return { path: candidate, real, stat: direct, root };
  }

  async directory(relativePath) {
    return this.existing(relativePath, 'directory');
  }

  async list(args, signal) {
    assertObject(args);
    assertKeys(args, new Set(['path']));
    throwIfAborted(signal);
    const target = await this.directory(args.path);
    let names;
    try {
      names = await fs.promises.readdir(target.real);
    } catch (error) {
      throw mapFsError(error, 'list');
    }
    names = names.filter((name) => !CREDENTIAL_SEGMENTS.has(name.toLowerCase()));
    names.sort((a, b) => a.localeCompare(b));
    const truncated = names.length > MAX_LIST_ENTRIES;
    const entries = [];
    for (const name of names.slice(0, MAX_LIST_ENTRIES)) {
      throwIfAborted(signal);
      const child = path.join(target.real, name);
      let stat;
      try {
        stat = await fs.promises.lstat(child);
      } catch (error) {
        throw mapFsError(error, 'list');
      }
      entries.push({
        path: path.posix.join(args.path === '.' ? '' : args.path, name),
        type: stat.isSymbolicLink()
          ? 'symlink'
          : stat.isDirectory()
            ? 'directory'
            : stat.isFile()
              ? 'file'
              : 'other',
        size: stat.isFile() ? stat.size : 0,
      });
    }
    return { entries, truncated };
  }

  async readText(args, signal) {
    assertObject(args);
    assertKeys(args, new Set(['path', 'start_line', 'max_lines']));
    const startLine = args.start_line ?? 1;
    const maxLines = args.max_lines ?? 400;
    if (!Number.isInteger(startLine) || startLine < 1) {
      throw new HostToolError('invalid_arguments', 'start_line must be an integer >= 1');
    }
    if (!Number.isInteger(maxLines) || maxLines < 1 || maxLines > 2000) {
      throw new HostToolError('invalid_arguments', 'max_lines must be between 1 and 2000');
    }
    throwIfAborted(signal);
    const target = await this.existing(args.path, 'file');
    if (target.stat.size > MAX_READ_BYTES) {
      throw new HostToolError('invalid_arguments', `file exceeds ${MAX_READ_BYTES} bytes`);
    }
    let data;
    try {
      data = await fs.promises.readFile(target.real);
    } catch (error) {
      throw mapFsError(error, 'read');
    }
    throwIfAborted(signal);
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch (_error) {
      throw new HostToolError('invalid_arguments', 'file is not valid UTF-8 text');
    }
    const lines = content.split(/\r?\n/);
    const selected = lines.slice(startLine - 1, startLine - 1 + maxLines);
    const endLine = selected.length > 0 ? startLine + selected.length - 1 : startLine - 1;
    return {
      text: selected.join('\n'),
      start_line: startLine,
      end_line: endLine,
      truncated: startLine > 1 || endLine < lines.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
    };
  }

  async writeText(args, signal) {
    assertObject(args);
    assertKeys(args, new Set(['path', 'content', 'expected_sha256']));
    if (typeof args.content !== 'string') {
      throw new HostToolError('invalid_arguments', 'content must be a string');
    }
    const bytes = Buffer.from(args.content, 'utf8');
    if (bytes.length > MAX_WRITE_BYTES) {
      throw new HostToolError('invalid_arguments', `content exceeds ${MAX_WRITE_BYTES} bytes`);
    }
    const expected = args.expected_sha256;
    if (expected !== null && (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected))) {
      throw new HostToolError('invalid_arguments', 'expected_sha256 must be 64 lowercase hex characters or null');
    }
    throwIfAborted(signal);

    const candidate = this.candidate(args.path);
    const root = await this.realWorkspace();
    const parent = await fs.promises.realpath(path.dirname(candidate)).catch((error) => {
      throw mapFsError(error, 'parent directory');
    });
    if (!isInside(parent, root)) {
      throw new HostToolError('permission_denied', 'path escapes the workspace');
    }
    if (containsCredentialSegment(parent, root)) {
      throw new HostToolError('permission_denied', 'credential directories are not accessible');
    }
    await this.assertOutsideDenied(candidate, parent);
    const destination = path.join(parent, path.basename(candidate));

    let existing = null;
    try {
      existing = await fs.promises.lstat(destination);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw mapFsError(error, 'write');
      }
    }
    if (existing?.isSymbolicLink()) {
      throw new HostToolError('permission_denied', 'final symlinks are not followed');
    }
    if (existing && !existing.isFile()) {
      throw new HostToolError('invalid_arguments', 'path is not a regular file');
    }
    if (!existing && expected !== null) {
      throw new HostToolError('conflict', 'file no longer exists');
    }
    if (existing && expected === null) {
      throw new HostToolError('conflict', 'file already exists');
    }
    if (existing) {
      const current = await fs.promises.readFile(destination);
      const actual = crypto.createHash('sha256').update(current).digest('hex');
      if (actual !== expected) {
        throw new HostToolError('conflict', 'file changed since it was read', {
          details: { actual_sha256: actual },
        });
      }
    }

    throwIfAborted(signal);
    const temporary = path.join(parent, `.${path.basename(candidate)}.${crypto.randomUUID()}.tmp`);
    try {
      await fs.promises.writeFile(temporary, bytes, {
        flag: 'wx',
        mode: existing ? existing.mode & 0o777 : 0o600,
      });
      throwIfAborted(signal);

      let latest = null;
      try {
        latest = await fs.promises.lstat(destination);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }
      if (latest?.isSymbolicLink()) {
        throw new HostToolError('permission_denied', 'target became a symlink');
      }
      if (existing) {
        if (!latest?.isFile()) {
          throw new HostToolError('conflict', 'file changed before commit');
        }
        const latestBytes = await fs.promises.readFile(destination);
        const latestHash = crypto.createHash('sha256').update(latestBytes).digest('hex');
        if (latestHash !== expected) {
          throw new HostToolError('conflict', 'file changed before commit', {
            details: { actual_sha256: latestHash },
          });
        }
      } else if (latest) {
        throw new HostToolError('conflict', 'file was created before commit');
      }
      await fs.promises.rename(temporary, destination);
    } catch (error) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw mapFsError(error, 'write');
    }

    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return { path: args.path, bytes: bytes.length, sha256, created: !existing };
  }
}

module.exports = {
  MAX_LIST_ENTRIES,
  MAX_READ_BYTES,
  MAX_WRITE_BYTES,
  WorkspaceFiles,
  containsCredentialSegment,
  isInside,
  validateRelativePath,
};
