'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const CODES = Object.freeze({
  OK: 0,
  ERR_NULL_HANDLE: -1,
  ERR_INVALID_ARG: -2,
  ERR_STATE_MISUSE: -3,
  ERR_INTERNAL: -4,
  ERR_PANIC: -5,
  ERR_BUFFER_TOO_SMALL: -6,
  POLL_OK: 1,
  POLL_EMPTY: 2,
  POLL_CLOSED: 3,
  POLL_BUFFER_TOO_SMALL: 4,
  STATUS_IDLE: 0,
  STATUS_RUNNING: 1,
  STATUS_DONE: 2,
  STATUS_CANCELLED: 3,
  STATUS_FAILED: 4,
  STATUS_BUDGET_EXCEEDED: 5,
  STATUS_INTERRUPTED: 6,
  DECISION_REJECT: 0,
  DECISION_APPROVE: 1,
});

const EXPORT_ALL = 0xffffffffffffffffn;

function defaultLibraryPath() {
  if (process.env.MAKO_CORE_LIB) {
    return path.resolve(process.env.MAKO_CORE_LIB);
  }
  const libraryName = {
    darwin: 'libmako_core.dylib',
    win32: 'mako_core.dll',
    linux: 'libmako_core.so',
  }[os.platform()];
  if (!libraryName) {
    throw new Error(`unsupported platform for libmako_core: ${os.platform()}`);
  }
  const fromProjectRoot = path.resolve(
    process.cwd(),
    '..',
    'mako-core',
    'target',
    'release',
    libraryName,
  );
  if (fs.existsSync(fromProjectRoot)) {
    return fromProjectRoot;
  }
  return path.resolve(__dirname, '../../mako-core/target/release', libraryName);
}

function loadKoffi(koffiImpl) {
  if (koffiImpl) {
    return koffiImpl;
  }
  try {
    return require('koffi');
  } catch (err) {
    throw new Error(`failed to load koffi; run npm install first: ${err.message}`);
  }
}

const typeCache = new WeakMap();

function declareTypes(koffi) {
  const cached = typeCache.get(koffi);
  if (cached) {
    return cached;
  }
  const engine = koffi.opaque('MakoEngine');
  const run = koffi.opaque('MakoRun');
  const enginePtr = koffi.pointer('MakoEnginePtr', engine);
  const runPtr = koffi.pointer('MakoRunPtr', run);
  const types = {
    enginePtr,
    runPtr,
    engineOut: koffi.out(koffi.pointer(engine, 2)),
    runOut: koffi.out(koffi.pointer(run, 2)),
    sizeOut: koffi.out(koffi.pointer('size_t')),
  };
  typeCache.set(koffi, types);
  return types;
}

function createBinding(options = {}) {
  const koffi = loadKoffi(options.koffi);
  const libraryPath = options.libraryPath || defaultLibraryPath();
  const library = koffi.load(libraryPath);
  const types = declareTypes(koffi);
  const fn = (name, result, args) => library.func(name, result, args);

  const api = {
    engineCreate: fn('mako_engine_create', 'int32_t', ['const uint8_t *', 'size_t', types.engineOut]),
    load: fn('mako_load', 'int32_t', [
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      types.engineOut,
    ]),
    engineDestroy: fn('mako_engine_destroy', 'void', [types.enginePtr]),
    runDestroy: fn('mako_run_destroy', 'void', [types.runPtr]),
    submit: fn('mako_submit', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      types.runOut,
    ]),
    continueTask: fn('mako_continue_task', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      types.runOut,
    ]),
    resume: fn('mako_resume', 'int32_t', [types.enginePtr, types.runOut]),
    taskStatus: fn('mako_task_status', 'int32_t', [types.enginePtr]),
    pollEvent: fn('mako_poll_event', 'int32_t', [
      types.runPtr,
      'uint8_t *',
      'size_t',
      types.sizeOut,
    ]),
    decide: fn('mako_decide', 'int32_t', [
      types.runPtr,
      'const uint8_t *',
      'size_t',
      'int32_t',
    ]),
    cancel: fn('mako_cancel', 'int32_t', [types.runPtr]),
    export: fn('mako_export', 'int32_t', [
      types.enginePtr,
      'uint64_t',
      'uint8_t *',
      'size_t',
      types.sizeOut,
    ]),
    lastError: fn('mako_last_error', 'int32_t', [
      'uint8_t *',
      'size_t',
      types.sizeOut,
    ]),
  };

  function readLastError() {
    const outLen = [0];
    let code = api.lastError(null, 0, outLen);
    if (code === CODES.ERR_BUFFER_TOO_SMALL) {
      const buffer = Buffer.alloc(outLen[0]);
      code = api.lastError(buffer, buffer.length, outLen);
      if (code === CODES.OK) {
        return buffer.subarray(0, outLen[0]).toString('utf8');
      }
    }
    return code === CODES.OK ? '' : `mako_last_error returned ${code}`;
  }

  function throwCode(operation, code) {
    const detail = readLastError();
    throw new Error(detail ? `${operation}: ${detail}` : `${operation} failed with code ${code}`);
  }

  function expectOk(operation, code) {
    if (code !== CODES.OK) {
      throwCode(operation, code);
    }
  }

  function callWithOutBuffer(fn, leadingArgs, tooSmallCode, okCode) {
    const outLen = [0];
    let code = fn(...leadingArgs, null, 0, outLen);
    if (code === tooSmallCode) {
      const buffer = Buffer.alloc(outLen[0]);
      code = fn(...leadingArgs, buffer, buffer.length, outLen);
      return { code, bytes: buffer.subarray(0, outLen[0]) };
    }
    if (code === okCode) {
      return { code, bytes: Buffer.alloc(0) };
    }
    return { code, bytes: Buffer.alloc(0) };
  }

  function utf8(value) {
    return Buffer.from(value, 'utf8');
  }

  function createdHandle(operation, code, out) {
    expectOk(operation, code);
    if (!out[0]) {
      throw new Error(`${operation} returned a null handle`);
    }
    return out[0];
  }

  return Object.freeze({
    CODES,
    EXPORT_ALL,
    libraryPath,

    engineCreate(configJson) {
      const config = utf8(configJson);
      const out = [null];
      return createdHandle('mako_engine_create', api.engineCreate(config, config.length, out), out);
    },

    load(configJson, envelopeJson) {
      const config = utf8(configJson);
      const envelope = utf8(envelopeJson);
      const out = [null];
      return createdHandle(
        'mako_load',
        api.load(config, config.length, envelope, envelope.length, out),
        out,
      );
    },

    engineDestroy(engine) {
      api.engineDestroy(engine);
    },

    runDestroy(run) {
      api.runDestroy(run);
    },

    submit(engine, goal) {
      const bytes = utf8(goal);
      const out = [null];
      return createdHandle('mako_submit', api.submit(engine, bytes, bytes.length, out), out);
    },

    continueTask(engine, goal) {
      const bytes = utf8(goal);
      const out = [null];
      return createdHandle(
        'mako_continue_task',
        api.continueTask(engine, bytes, bytes.length, out),
        out,
      );
    },

    resume(engine) {
      const out = [null];
      return createdHandle('mako_resume', api.resume(engine, out), out);
    },

    taskStatus(engine) {
      const code = api.taskStatus(engine);
      if (code < 0) {
        throwCode('mako_task_status', code);
      }
      return code;
    },

    pollEvent(run) {
      const result = callWithOutBuffer(
        api.pollEvent,
        [run],
        CODES.POLL_BUFFER_TOO_SMALL,
        CODES.POLL_OK,
      );
      if (result.code < 0) {
        throwCode('mako_poll_event', result.code);
      }
      return result;
    },

    decide(run, callId, decisionCode) {
      const bytes = utf8(callId);
      expectOk('mako_decide', api.decide(run, bytes, bytes.length, decisionCode));
    },

    cancel(run) {
      expectOk('mako_cancel', api.cancel(run));
    },

    export(engine, uptoSeq = EXPORT_ALL) {
      const result = callWithOutBuffer(
        api.export,
        [engine, uptoSeq],
        CODES.ERR_BUFFER_TOO_SMALL,
        CODES.OK,
      );
      expectOk('mako_export', result.code);
      return result.bytes.toString('utf8');
    },

    lastError: readLastError,
  });
}

module.exports = {
  CODES,
  EXPORT_ALL,
  createBinding,
  defaultLibraryPath,
};
