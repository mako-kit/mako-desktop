'use strict';

const { normalizeBaseUrl } = require('./config');

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 1_048_576;

async function readLimitedBody(response, limit = MAX_BODY_BYTES) {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > limit) {
    return { tooLarge: true, text: '' };
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    return { tooLarge: Buffer.byteLength(text, 'utf8') > limit, text };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return { tooLarge: true, text: '' };
    }
    chunks.push(Buffer.from(value));
  }
  return { tooLarge: false, text: Buffer.concat(chunks, total).toString('utf8') };
}

function classifyStatus(status) {
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 404 || status === 405 || status === 501) return 'models_unsupported';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'endpoint_unreachable';
  return 'invalid_response';
}

async function fetchModelCatalog({
  baseUrl,
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    return { ok: false, kind: 'missing_key', status: null, models: [], warnings: [], message: '未配置 API key' };
  }
  let url;
  try {
    url = normalizeBaseUrl(baseUrl) + '/models';
  } catch (error) {
    return { ok: false, kind: 'invalid_response', status: null, models: [], warnings: [], message: error.message };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const done = (result) => {
    clearTimeout(timer);
    return result;
  };
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    const timeout = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    return done({
      ok: false,
      kind: timeout ? 'timeout' : 'endpoint_unreachable',
      status: null,
      models: [],
      warnings: [],
      message: timeout ? '获取模型列表超时' : '无法连接模型列表端点',
    });
  }
  if (!response.ok) {
    return done({
      ok: false,
      kind: classifyStatus(response.status),
      status: response.status,
      models: [],
      warnings: [],
      message: '模型列表请求失败（HTTP ' + response.status + '）',
    });
  }
  let bodyResult;
  try {
    bodyResult = await readLimitedBody(response);
  } catch (_error) {
    return done({ ok: false, kind: controller.signal.aborted ? 'timeout' : 'invalid_response', status: response.status, models: [], warnings: [], message: controller.signal.aborted ? '获取模型列表超时' : '无法读取模型列表响应' });
  }
  if (bodyResult.tooLarge) {
    return done({ ok: false, kind: 'invalid_response', status: response.status, models: [], warnings: [], message: '模型列表响应过大' });
  }
  const body = bodyResult.text;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (_error) {
    return done({ ok: false, kind: 'invalid_response', status: response.status, models: [], warnings: [], message: '模型列表不是有效 JSON' });
  }
  if (!parsed || !Array.isArray(parsed.data) || (parsed.object !== undefined && parsed.object !== 'list')) {
    return done({ ok: false, kind: 'invalid_response', status: response.status, models: [], warnings: [], message: '模型列表响应格式无效' });
  }
  const seen = new Set();
  const models = [];
  let duplicates = 0;
  for (const item of parsed.data) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    if (seen.has(id)) {
      duplicates += 1;
      continue;
    }
    seen.add(id);
    models.push(id);
  }
  const warnings = [];
  if (duplicates) warnings.push('已忽略 ' + duplicates + ' 个重复模型 ID');
  if (models.length === 0) warnings.push('服务未返回模型，请手动输入');
  return done({
    ok: true,
    kind: 'ok',
    status: response.status,
    models,
    warnings,
    message: models.length ? '模型列表已更新' : '模型列表为空',
    fetchedAt: new Date().toISOString(),
  });
}

module.exports = { DEFAULT_TIMEOUT_MS, MAX_BODY_BYTES, fetchModelCatalog, readLimitedBody };
