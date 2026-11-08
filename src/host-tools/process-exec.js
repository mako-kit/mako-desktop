'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  HostToolError,
  assertKeys,
  assertObject,
  throwIfAborted,
} = require('./errors');

const MAX_OUTPUT_BYTES = 1024 * 1024;
const PROGRAM_PATTERN = /^[A-Za-z0-9._+-]+$/;

function minimalEnvironment(env = process.env) {
  const names = process.platform === 'win32'
    ? ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'TEMP', 'TMP']
    : ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'];
  const output = {};
  for (const name of names) {
    if (typeof env[name] === 'string' && env[name]) {
      output[name] = env[name];
    }
  }
  return output;
}

async function resolveProgram(program, env = process.env) {
  const searchPath = env.PATH || env.Path || '';
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const suffix = process.platform === 'win32' && !path.extname(program) ? extension : '';
      const candidate = path.join(directory, `${program}${suffix}`);
      try {
        const stat = await fs.promises.stat(candidate);
        await fs.promises.access(candidate, fs.constants.X_OK);
        if (stat.isFile()) {
          return candidate;
        }
      } catch (_error) {}
    }
  }
  throw new HostToolError('unavailable', `allowlisted program is not available: ${program}`);
}

class ProcessExec {
  constructor({ workspaceFiles, allowlist = [], env = process.env, spawnImpl = spawn } = {}) {
    if (!workspaceFiles) {
      throw new Error('ProcessExec requires workspaceFiles');
    }
    this.workspaceFiles = workspaceFiles;
    this.allowlist = new Set(allowlist);
    this.env = env;
    this.spawn = spawnImpl;
  }

  async exec(args, signal) {
    assertObject(args);
    assertKeys(args, new Set(['program', 'args', 'cwd', 'timeout_ms']));
    if (typeof args.program !== 'string' || !PROGRAM_PATTERN.test(args.program) || args.program.length > 64) {
      throw new HostToolError('invalid_arguments', 'program must be a basename');
    }
    if (!this.allowlist.has(args.program)) {
      throw new HostToolError('permission_denied', 'program is not allowlisted');
    }
    if (!Array.isArray(args.args) || args.args.length > 64 ||
        args.args.some((value) => typeof value !== 'string' || value.length > 4096)) {
      throw new HostToolError('invalid_arguments', 'args must contain at most 64 bounded strings');
    }
    if (!Number.isInteger(args.timeout_ms) || args.timeout_ms < 100 || args.timeout_ms > 120000) {
      throw new HostToolError('invalid_arguments', 'timeout_ms must be between 100 and 120000');
    }
    throwIfAborted(signal);
    const cwd = await this.workspaceFiles.directory(args.cwd);
    const executable = await resolveProgram(args.program, this.env);
    throwIfAborted(signal);
    const started = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let outputBytes = 0;
      const stdout = [];
      const stderr = [];
      const child = this.spawn(executable, args.args, {
        cwd: cwd.real,
        env: minimalEnvironment(this.env),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (action, value, { keepForceKill = false } = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (!keepForceKill) clearTimeout(forceKill);
        signal?.removeEventListener('abort', onAbort);
        action(value);
      };
      const terminate = () => {
        if (!child.killed) child.kill('SIGTERM');
      };
      let forceKill = null;
      const terminateThenKill = () => {
        terminate();
        forceKill = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 250);
        forceKill.unref?.();
      };
      const onAbort = () => {
        terminateThenKill();
        finish(reject, new HostToolError('cancelled', 'Process execution was cancelled'), { keepForceKill: true });
      };
      const timeout = setTimeout(() => {
        terminateThenKill();
        finish(reject, new HostToolError('timeout', 'Process execution timed out', { retryable: true }), { keepForceKill: true });
      }, args.timeout_ms);

      const collect = (target) => (chunk) => {
        if (settled) return;
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          terminateThenKill();
          finish(reject, new HostToolError('failed', 'Process output exceeded the size limit'), { keepForceKill: true });
          return;
        }
        target.push(chunk);
      };
      child.stdout.on('data', collect(stdout));
      child.stderr.on('data', collect(stderr));
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', () => {
        finish(reject, new HostToolError('unavailable', 'Process could not be started'));
      });
      child.on('close', (code, closeSignal) => {
        const content = {
          exit_code: code,
          signal: closeSignal,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          truncated: false,
          duration_ms: Date.now() - started,
        };
        if (code === 0) {
          finish(resolve, content);
        } else {
          finish(reject, new HostToolError('failed', `Process exited with code ${code}`, { details: content }));
        }
      });
    });
  }
}

module.exports = {
  MAX_OUTPUT_BYTES,
  ProcessExec,
  minimalEnvironment,
  resolveProgram,
};
