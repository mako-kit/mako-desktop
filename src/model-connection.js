'use strict';

const { redact, truncate } = require('./redaction');

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BODY_CHARS = 2048;
const MAX_MESSAGE_CHARS = 512;

function normalizeChatCompletionsUrl(baseUrl) {
  const value = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!value) {
    throw new Error('base_url 不能为空');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_err) {
    throw new Error('base_url 不是合法 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('base_url 只允许 http:// 或 https://');
  }
  const withoutTrailingSlash = value.replace(/\/+$/, '');
  return withoutTrailingSlash.endsWith('/chat/completions')
    ? withoutTrailingSlash
    : `${withoutTrailingSlash}/chat/completions`;
}

async function readLimitedBody(response, limit = MAX_BODY_CHARS) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    if (typeof response.text !== 'function') {
      return '';
    }
    const body = await response.text();
    return String(body || '').slice(0, limit);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = '';
  try {
    while (output.length < limit) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      output += decoder.decode(value, { stream: true });
    }
    output += decoder.decode();
  } finally {
    try {
      await reader.cancel();
    } catch (_err) {}
  }
  return output.slice(0, limit);
}

function classifyStatus(status) {
  if (status >= 200 && status < 300) {
    return 'ok';
  }
  if (status === 401 || status === 403) {
    return 'auth_failed';
  }
  if (status === 404) {
    return 'model_not_found';
  }
  if (status === 400 || status === 422) {
    return 'unsupported_param';
  }
  if (status === 429) {
    return 'rate_limited';
  }
  if (status >= 500) {
    return 'endpoint_unreachable';
  }
  return 'internal';
}

function classifyTransportError(error, didTimeout) {
  const code = error?.cause?.code || error?.code || '';
  if (
    didTimeout ||
    error?.name === 'AbortError' ||
    error?.name === 'TimeoutError' ||
    code === 'ABORT_ERR'
  ) {
    return 'timeout';
  }
  if (
    [
      'ENOTFOUND',
      'EAI_AGAIN',
      'ECONNREFUSED',
      'ECONNRESET',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ETIMEDOUT',
      'CERT_HAS_EXPIRED',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    ].includes(code) ||
    error?.name === 'TypeError'
  ) {
    return 'endpoint_unreachable';
  }
  return 'internal';
}

function safeMessage(value, apiKey) {
  return truncate(redact(value, [apiKey]), MAX_MESSAGE_CHARS);
}

async function testModelConnection({
  baseUrl,
  model,
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const startedAt = Date.now();
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    return {
      ok: false,
      status: null,
      kind: 'missing_key',
      message: '未配置 API key',
      durationMs: 0,
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      status: null,
      kind: 'internal',
      message: '当前运行时没有可用的 fetch',
      durationMs: Date.now() - startedAt,
    };
  }

  let url;
  try {
    url = normalizeChatCompletionsUrl(baseUrl);
  } catch (err) {
    return {
      ok: false,
      status: null,
      kind: 'internal',
      message: safeMessage(err.message, key),
      durationMs: Date.now() - startedAt,
    };
  }
  if (typeof model !== 'string' || model.trim() === '') {
    return {
      ok: false,
      status: null,
      kind: 'internal',
      message: '模型名称不能为空',
      durationMs: Date.now() - startedAt,
    };
  }

  const controller = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: model.trim(),
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      }),
      signal: controller.signal,
    });
    const status = typeof response.status === 'number' ? response.status : null;
    const kind = status === null ? 'internal' : classifyStatus(status);
    if (kind === 'ok') {
      try {
        await readLimitedBody(response);
      } catch (_err) {}
      return {
        ok: true,
        status,
        kind,
        message: `连接成功（HTTP ${status}）`,
        durationMs: Date.now() - startedAt,
      };
    }

    let body = '';
    try {
      body = await readLimitedBody(response);
    } catch (_err) {}
    const detail = body.trim() ? `：${body.trim()}` : '';
    return {
      ok: false,
      status,
      kind,
      message: safeMessage(`连接失败（HTTP ${status ?? '未知'}）${detail}`, key),
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const kind = classifyTransportError(err, didTimeout);
    const prefix = kind === 'timeout' ? '连接超时' : '连接失败';
    return {
      ok: false,
      status: null,
      kind,
      message: safeMessage(`${prefix}：${err?.message || String(err)}`, key),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_MESSAGE_CHARS,
  normalizeChatCompletionsUrl,
  testModelConnection,
};
