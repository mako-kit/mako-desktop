export const errorReasonLabels = Object.freeze({
  missing_key: '未配置密钥',
  auth_failed: '认证失败',
  rate_limited: '请求频率受限',
  endpoint_unreachable: '服务不可达',
  model_not_found: '模型不存在',
  unsupported_param: '请求参数不受支持',
  context_length_exceeded: '上下文超出上限',
  cancelled: '已取消',
  timeout: '请求超时',
  worker_missing: '缺少 worker',
  tool_failed: '工具执行失败',
  internal: '内部错误',
});

export const connectionKindLabels = Object.freeze({
  ok: '连接成功',
  missing_key: '未配置密钥',
  auth_failed: '认证失败',
  rate_limited: '请求频率受限',
  endpoint_unreachable: '服务不可达',
  model_not_found: '模型不存在',
  unsupported_param: '请求参数不受支持',
  timeout: '请求超时',
  internal: '内部错误',
});

const CONFIG_FIRST_REASONS = new Set([
  'missing_key',
  'auth_failed',
  'endpoint_unreachable',
  'model_not_found',
  'unsupported_param',
]);

export function errorReasonLabel(reason, httpStatus = null) {
  if (reason === undefined || reason === null || reason === '') {
    return '';
  }
  if (reason === 'internal' && httpStatus === 404) {
    return '接口路径或资源不存在';
  }
  return errorReasonLabels[reason] || String(reason);
}

export function connectionKindLabel(kind) {
  return connectionKindLabels[kind] || String(kind || '未知结果');
}

// retryable 缺省时允许重试；只有 core 明确给出 false 才禁用。
export function errorActionLayout(reason, retryable, httpStatus = null) {
  return {
    primary:
      CONFIG_FIRST_REASONS.has(reason) || (reason === 'internal' && httpStatus === 404)
        ? 'config'
        : 'retry',
    retryDisabled: retryable === false,
  };
}

// 启动错误卡：config-fatal 时面板只读，重试才是可执行动作；
// 其余启动态沿用 reason 的主次规则，未知启动态按“配置优先”处理。
export function startupActionLayout(runtimeState, issueKind, retryable) {
  if (runtimeState === 'config-fatal') {
    return { primary: 'retry', retryDisabled: retryable === false };
  }
  if (
    issueKind === 'needs-credential' ||
    issueKind === 'runtime-fatal' ||
    issueKind === undefined ||
    issueKind === null ||
    issueKind === ''
  ) {
    return { primary: 'config', retryDisabled: retryable === false };
  }
  return errorActionLayout(issueKind, retryable);
}

export function hasStructuredError(item) {
  return Boolean(item && item.reason !== undefined && item.reason !== null);
}
