'use strict';

class HostToolError extends Error {
  constructor(code, message, { retryable = false, details = {} } = {}) {
    super(message);
    this.name = 'HostToolError';
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

function success(content, summary, metadata = {}) {
  return { ok: true, content, summary, metadata };
}

function failure(error) {
  const known = error instanceof HostToolError;
  return {
    ok: false,
    error: {
      code: known ? error.code : 'failed',
      message: known ? error.message : 'Host tool execution failed',
      retryable: known ? error.retryable : false,
      details: known ? error.details : {},
    },
  };
}

function assertObject(value, label = 'arguments') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HostToolError('invalid_arguments', `${label} must be an object`);
  }
  return value;
}

function assertKeys(value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new HostToolError('invalid_arguments', `unknown argument: ${key}`);
    }
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new HostToolError('cancelled', 'Host tool call was cancelled');
  }
}

module.exports = {
  HostToolError,
  assertKeys,
  assertObject,
  failure,
  success,
  throwIfAborted,
};
