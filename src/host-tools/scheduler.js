'use strict';

const { CODES } = require('../binding');

function timeoutResult() {
  return {
    ok: false,
    error: {
      code: 'timeout',
      message: 'Host tool exceeded its core deadline',
      retryable: true,
      details: {},
    },
  };
}

function internalFailure() {
  return {
    ok: false,
    error: {
      code: 'failed',
      message: 'Host tool execution failed',
      retryable: false,
      details: {},
    },
  };
}

function validateResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean') {
    throw new Error('host tool produced an invalid result envelope');
  }
  if (result.ok) {
    if (typeof result.summary !== 'string' || !Object.hasOwn(result, 'content')) {
      throw new Error('host tool success result is incomplete');
    }
  } else if (!result.error || typeof result.error.code !== 'string' ||
             typeof result.error.message !== 'string' || typeof result.error.retryable !== 'boolean') {
    throw new Error('host tool failure result is incomplete');
  }
  return result;
}

class HostToolScheduler {
  constructor({ binding, engine, hostTools, onState = () => {}, maxPerTick = 32 }) {
    this.binding = binding;
    this.engine = engine;
    this.hostTools = hostTools;
    this.onState = onState;
    this.maxPerTick = maxPerTick;
    this.pending = new Map();
    this.seenRequestIds = new Set();
    this.closed = false;
  }

  get pendingCount() {
    return this.pending.size;
  }

  tick() {
    if (this.closed) return false;
    let activity = this.pollMessages();
    activity = this.flushReady() || activity;
    return activity;
  }

  pollMessages() {
    let activity = false;
    for (let index = 0; index < this.maxPerTick; index += 1) {
      const polled = this.binding.pollHostTool(this.engine);
      if (polled.code === CODES.POLL_EMPTY) break;
      if (polled.code !== CODES.POLL_OK) {
        throw new Error(`unexpected host-tool poll code: ${polled.code}`);
      }
      activity = true;
      let message;
      try {
        message = JSON.parse(polled.bytes.toString('utf8'));
      } catch (error) {
        throw new Error(`invalid host-tool message: ${error.message}`);
      }
      if (message.type === 'call') {
        this.start(message);
      } else if (message.type === 'cancel') {
        this.cancel(message.request_id, message.reason || 'cancelled');
      } else {
        throw new Error(`unknown host-tool message type: ${message.type}`);
      }
    }
    return activity;
  }

  start(message) {
    if (typeof message.request_id !== 'string' || !message.request_id ||
        typeof message.call_id !== 'string' || typeof message.tool !== 'string') {
      throw new Error('host-tool call is missing identifiers');
    }
    if (this.seenRequestIds.has(message.request_id)) {
      return;
    }
    this.seenRequestIds.add(message.request_id);
    const controller = new AbortController();
    const deadline = Number.isFinite(message.deadline_ms) && message.deadline_ms > 0
      ? message.deadline_ms
      : 30000;
    const entry = {
      message,
      controller,
      stage: 'running',
      result: null,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      if (entry.stage !== 'running') return;
      entry.controller.abort();
      entry.stage = 'ready';
      entry.result = timeoutResult();
    }, deadline);
    this.pending.set(message.request_id, entry);
    this.onState({ ...message, state: 'running' });
    Promise.resolve()
      .then(() => {
        if (entry.stage !== 'running' || this.pending.get(message.request_id) !== entry) {
          return null;
        }
        return this.hostTools.execute(message, controller.signal);
      })
      .then((result) => {
        if (entry.stage !== 'running' || this.pending.get(message.request_id) !== entry) return;
        entry.result = validateResult(result);
        entry.stage = 'ready';
      })
      .catch(() => {
        if (entry.stage !== 'running' || this.pending.get(message.request_id) !== entry) return;
        entry.result = internalFailure();
        entry.stage = 'ready';
      });
  }

  cancel(requestId, reason) {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.stage = 'cancelled';
    entry.controller.abort();
    this.onState({ ...entry.message, state: 'cancelled', reason });
  }

  flushReady() {
    let activity = false;
    let completed = 0;
    for (const [requestId, entry] of this.pending) {
      if (entry.stage !== 'ready') continue;
      if (completed >= this.maxPerTick) break;
      completed += 1;
      activity = true;
      try {
        this.binding.completeHostTool(this.engine, requestId, JSON.stringify(entry.result));
      } catch (error) {
        if (error.code === CODES.ERR_STATE_MISUSE) {
          this.pending.delete(requestId);
          clearTimeout(entry.timer);
          entry.controller.abort();
          this.onState({ ...entry.message, state: 'late' });
          continue;
        }
        throw error;
      }
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.stage = 'completed';
      this.onState({ ...entry.message, state: 'completed', result: entry.result });
    }
    return activity;
  }

  close(reason = 'engine_closed') {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.controller.abort();
      this.onState({ ...entry.message, state: 'cancelled', reason });
    }
    this.pending.clear();
  }
}

module.exports = {
  HostToolScheduler,
  validateResult,
};
