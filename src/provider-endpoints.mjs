export const CHAT_COMPLETIONS_SUFFIX = '/chat/completions';

export function normalizeBaseUrl(value, field = 'base_url') {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error(`config field ${field} must be a non-empty URL`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_error) {
    throw new Error(`config field ${field} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`config field ${field} must use http or https`);
  }
  const authority = trimmed.match(/^https?:\/\/([^/?#]*)/i)?.[1] || '';
  if (parsed.username || parsed.password || authority.includes('@')) {
    throw new Error(`config field ${field} must not include URL credentials`);
  }
  if (trimmed.includes('?')) {
    throw new Error(`config field ${field} must not include a query`);
  }
  if (trimmed.includes('#')) {
    throw new Error(`config field ${field} must not include a fragment`);
  }
  return trimmed.replace(/\/+$/, '');
}

export function gatewayBaseUrl(baseUrl, field = 'base_url') {
  const normalized = normalizeBaseUrl(baseUrl, field);
  if (normalized.endsWith(CHAT_COMPLETIONS_SUFFIX)) return normalized;
  return normalized.endsWith('/v1') ? normalized : `${normalized}/v1`;
}

export function chatCompletionsUrl(baseUrl, field = 'base_url') {
  const normalized = gatewayBaseUrl(baseUrl, field);
  return normalized.endsWith(CHAT_COMPLETIONS_SUFFIX)
    ? normalized
    : `${normalized}${CHAT_COMPLETIONS_SUFFIX}`;
}

export function modelsUrl(baseUrl, field = 'base_url') {
  const normalized = normalizeBaseUrl(baseUrl, field);
  if (normalized.endsWith(CHAT_COMPLETIONS_SUFFIX)) {
    return `${normalized.slice(0, -CHAT_COMPLETIONS_SUFFIX.length)}/models`;
  }
  const apiRoot = gatewayBaseUrl(normalized, field);
  return `${apiRoot}/models`;
}
