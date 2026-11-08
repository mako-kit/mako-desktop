'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// mako-core host-tools C ABI 的错误码 / poll 码 / 状态 / 决策常量。
// 与 include/mako_core.h 一一对应；renderer/session 只认这些语义码，不认魔数。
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

// 哨兵常量：header 里是 UINT64_MAX。koffi 的 uint64_t 入参用 BigInt 传。
const EXPORT_ALL = 0xffffffffffffffffn;
// mako_steer 的 out_queued_id == STEER_INJECTED 表示消息进了活动 run（而非被降级入队）。
const STEER_INJECTED = 0xffffffffffffffffn;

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
    // 二级指针作为 out 参数：core 写回 opaque handle。
    engineOut: koffi.out(koffi.pointer(engine, 2)),
    runOut: koffi.out(koffi.pointer(run, 2)),
    sizeOut: koffi.out(koffi.pointer('size_t')),
    u64Out: koffi.out(koffi.pointer('uint64_t')),
    i32Out: koffi.out(koffi.pointer('int32_t')),
  };
  typeCache.set(koffi, types);
  return types;
}

// v8 图片帧编码器（design §3.3 / header v8 framing）：
//   u32 count (LE)
//   repeat: u8 kind | u16 mime_len (LE) | mime | u32 data_len (LE) | data
// 空数组 → 4 字节全零帧。
function encodeImages(images = []) {
  if (!Array.isArray(images)) {
    throw new Error('images must be an array');
  }
  if (images.length === 0) {
    return Buffer.alloc(4); // count = 0
  }
  const parts = [];
  const header = Buffer.alloc(4);
  header.writeUInt32LE(images.length, 0);
  parts.push(header);
  for (const image of images) {
    const kind = image.kind === 'inline' ? 1 : 0;
    const mime = Buffer.from(image.mime || '', 'utf8');
    const data =
      kind === 1
        ? Buffer.from(image.data || '', 'utf8') // inline: base64 文本字节
        : Buffer.from(image.path || '', 'utf8'); // path: UTF-8 路径
    // 字段顺序严格按头文件：kind | mime_len | mime | data_len | data（data_len 在 mime 之后）。
    const head = Buffer.alloc(1 + 2);
    head.writeUInt8(kind, 0);
    head.writeUInt16LE(mime.length, 1);
    const dataLength = Buffer.alloc(4);
    dataLength.writeUInt32LE(data.length, 0);
    parts.push(head, mime, dataLength, data);
  }
  return Buffer.concat(parts);
}

function createBinding(options = {}) {
  const koffi = loadKoffi(options.koffi);
  const libraryPath = options.libraryPath || defaultLibraryPath();
  const library = koffi.load(libraryPath);
  const types = declareTypes(koffi);
  const fn = (name, result, args) => library.func(name, result, args);

  // 全部 27 个正式 mako_* 函数声明。
  const api = {
    engineCreate: fn('mako_engine_create', 'int32_t', ['const uint8_t *', 'size_t', types.engineOut]),
    engineCreateWithApiKey: fn('mako_engine_create_with_api_key', 'int32_t', [
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      types.engineOut,
    ]),
    load: fn('mako_load', 'int32_t', [
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      types.engineOut,
    ]),
    loadWithApiKey: fn('mako_load_with_api_key', 'int32_t', [
      'const uint8_t *',
      'size_t',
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
    submitInput: fn('mako_submit_input', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      types.runOut,
    ]),
    continueTaskInput: fn('mako_continue_task_input', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      types.runOut,
    ]),
    submitInputWithOptions: fn('mako_submit_input_with_options', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      types.runOut,
    ]),
    continueTaskInputWithOptions: fn('mako_continue_task_input_with_options', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
      types.runOut,
    ]),
    resume: fn('mako_resume', 'int32_t', [types.enginePtr, types.runOut]),
    taskStatus: fn('mako_task_status', 'int32_t', [types.enginePtr]),
    registerHostTools: fn('mako_register_host_tools', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
    ]),
    pollHostTool: fn('mako_poll_host_tool', 'int32_t', [
      types.enginePtr,
      'uint8_t *',
      'size_t',
      types.sizeOut,
    ]),
    completeHostTool: fn('mako_complete_host_tool', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      'const uint8_t *',
      'size_t',
    ]),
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
    steer: fn('mako_steer', 'int32_t', [
      types.runPtr,
      'const uint8_t *',
      'size_t',
      types.u64Out,
    ]),
    enqueue: fn('mako_enqueue', 'int32_t', [
      types.enginePtr,
      'const uint8_t *',
      'size_t',
      types.u64Out,
    ]),
    cancelQueued: fn('mako_cancel_queued', 'int32_t', [
      types.enginePtr,
      'uint64_t',
      types.i32Out,
    ]),
    queueSnapshot: fn('mako_queue_snapshot', 'int32_t', [
      types.enginePtr,
      'uint8_t *',
      'size_t',
      types.sizeOut,
    ]),
    nextRun: fn('mako_next_run', 'int32_t', [types.enginePtr, types.runOut]),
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

  // 同线程立即读取最近一次同步错误。无 handle，但必须与失败调用同线程（header 约束）。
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
    const error = new Error(detail ? `${operation}: ${detail}` : `${operation} failed with code ${code}`);
    error.code = code;
    error.operation = operation;
    throw error;
  }

  function expectOk(operation, code) {
    if (code !== CODES.OK) {
      throwCode(operation, code);
    }
  }

  // 统一两步缓冲（design §3.2）：先查长度，再分配复制。
  // tooSmallCode 区分两套："poll" 用 POLL_BUFFER_TOO_SMALL，其余用 ERR_BUFFER_TOO_SMALL。
  function callWithOutBuffer(invoke, leadingArgs, tooSmallCode, okCode) {
    const outLen = [0];
    let code = invoke(...leadingArgs, null, 0, outLen);
    if (code === tooSmallCode) {
      const buffer = Buffer.alloc(outLen[0]);
      code = invoke(...leadingArgs, buffer, buffer.length, outLen);
      return { code, bytes: buffer.subarray(0, outLen[0]) };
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

  // 提交带图片入口的公共实现：submit_input / continue_task_input 共用。
  function submitWithImages(operation, invoke, engine, goal, images) {
    const goalBytes = utf8(goal);
    const frame = encodeImages(images);
    const out = [null];
    return createdHandle(
      operation,
      invoke(engine, goalBytes, goalBytes.length, frame, frame.length, out),
      out,
    );
  }

  function submitWithOptions(operation, invoke, engine, goal, images, options) {
    const goalBytes = utf8(goal);
    const frame = encodeImages(images);
    const optionsBytes = utf8(JSON.stringify(options || {}));
    const out = [null];
    return createdHandle(
      operation,
      invoke(
        engine,
        goalBytes,
        goalBytes.length,
        frame,
        frame.length,
        optionsBytes,
        optionsBytes.length,
        out,
      ),
      out,
    );
  }

  function loadWithApiKeyHandle(configJson, envelopeJson, apiKey) {
    const config = utf8(configJson);
    const envelope = utf8(envelopeJson);
    const key = utf8(apiKey);
    const out = [null];
    return createdHandle(
      'mako_load_with_api_key',
      api.loadWithApiKey(
        config,
        config.length,
        envelope,
        envelope.length,
        key,
        key.length,
        out,
      ),
      out,
    );
  }

  return Object.freeze({
    CODES,
    EXPORT_ALL,
    STEER_INJECTED,
    libraryPath,
    encodeImages,

    engineCreate(configJson) {
      const config = utf8(configJson);
      const out = [null];
      return createdHandle('mako_engine_create', api.engineCreate(config, config.length, out), out);
    },

    engineCreateWithApiKey(configJson, apiKey) {
      const config = utf8(configJson);
      const key = utf8(apiKey);
      const out = [null];
      return createdHandle(
        'mako_engine_create_with_api_key',
        api.engineCreateWithApiKey(config, config.length, key, key.length, out),
        out,
      );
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

    loadWithApiKey(configJson, envelopeJson, apiKey) {
      return loadWithApiKeyHandle(configJson, envelopeJson, apiKey);
    },

    loadRegistered(configJson, envelopeJson, manifestJson) {
      const config = utf8(configJson);
      const envelope = utf8(envelopeJson);
      const out = [null];
      const engine = createdHandle(
        'mako_load',
        api.load(config, config.length, envelope, envelope.length, out),
        out,
      );
      try {
        const manifest = utf8(manifestJson);
        expectOk(
          'mako_register_host_tools',
          api.registerHostTools(engine, manifest, manifest.length),
        );
        return engine;
      } catch (error) {
        api.engineDestroy(engine);
        throw error;
      }
    },

    loadRegisteredWithApiKey(configJson, envelopeJson, apiKey, manifestJson) {
      const engine = loadWithApiKeyHandle(configJson, envelopeJson, apiKey);
      try {
        const manifest = utf8(manifestJson);
        expectOk(
          'mako_register_host_tools',
          api.registerHostTools(engine, manifest, manifest.length),
        );
        return engine;
      } catch (error) {
        api.engineDestroy(engine);
        throw error;
      }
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

    submitInput(engine, goal, images = []) {
      return submitWithImages('mako_submit_input', api.submitInput, engine, goal, images);
    },

    continueTaskInput(engine, goal, images = []) {
      return submitWithImages(
        'mako_continue_task_input',
        api.continueTaskInput,
        engine,
        goal,
        images,
      );
    },

    submitInputWithOptions(engine, goal, images = [], options = {}) {
      return submitWithOptions(
        'mako_submit_input_with_options',
        api.submitInputWithOptions,
        engine,
        goal,
        images,
        options,
      );
    },

    continueTaskInputWithOptions(engine, goal, images = [], options = {}) {
      return submitWithOptions(
        'mako_continue_task_input_with_options',
        api.continueTaskInputWithOptions,
        engine,
        goal,
        images,
        options,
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

    registerHostTools(engine, manifestJson) {
      const bytes = utf8(manifestJson);
      expectOk(
        'mako_register_host_tools',
        api.registerHostTools(engine, bytes, bytes.length),
      );
    },

    pollHostTool(engine) {
      const result = callWithOutBuffer(
        api.pollHostTool,
        [engine],
        CODES.POLL_BUFFER_TOO_SMALL,
        CODES.POLL_OK,
      );
      if (result.code < 0) {
        throwCode('mako_poll_host_tool', result.code);
      }
      return result;
    },

    completeHostTool(engine, requestId, resultJson) {
      const request = utf8(requestId);
      const result = utf8(resultJson);
      expectOk(
        'mako_complete_host_tool',
        api.completeHostTool(engine, request, request.length, result, result.length),
      );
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

    // v6 steering：注入 run。返回 queuedId（BigInt）；== STEER_INJECTED 表示进了活动 run，
    // 否则是被降级后的队列 item id。
    steer(run, text) {
      const bytes = utf8(text);
      const out = [0n];
      expectOk('mako_steer', api.steer(run, bytes, bytes.length, out));
      return out[0];
    },

    // v6 入队：返回队列 item id（BigInt），供 cancelQueued 用。
    enqueue(engine, goal) {
      const bytes = utf8(goal);
      const out = [0n];
      expectOk('mako_enqueue', api.enqueue(engine, bytes, bytes.length, out));
      return out[0];
    },

    // v6 取消入队项：id 为 BigInt；返回 true 表示确实移除了待执行项。
    cancelQueued(engine, id) {
      const out = [0];
      expectOk('mako_cancel_queued', api.cancelQueued(engine, BigInt(id), out));
      return out[0] === 1;
    },

    // v6 队列快照：两步缓冲，返回解析后的 [{id, goal}] 数组（head first）。
    queueSnapshot(engine) {
      const result = callWithOutBuffer(
        api.queueSnapshot,
        [engine],
        CODES.ERR_BUFFER_TOO_SMALL,
        CODES.OK,
      );
      expectOk('mako_queue_snapshot', result.code);
      const text = result.bytes.toString('utf8');
      return text ? JSON.parse(text) : [];
    },

    // v6 取下一个自动起的 run：POLL_OK → run；POLL_EMPTY → null；其余负码走错误翻译。
    // 注意：这里是 poll 码语义，不是普通 MAKO_OK。
    nextRun(engine) {
      const out = [null];
      const code = api.nextRun(engine, out);
      if (code === CODES.POLL_OK) {
        if (!out[0]) {
          throw new Error('mako_next_run returned POLL_OK with a null run');
        }
        return out[0];
      }
      if (code === CODES.POLL_EMPTY) {
        return null;
      }
      throwCode('mako_next_run', code);
      return null;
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
  STEER_INJECTED,
  createBinding,
  defaultLibraryPath,
  encodeImages,
};
