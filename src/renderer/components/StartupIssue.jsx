import ErrorActions from './ErrorActions.jsx';
import { startupActionLayout } from '../lib/errors.mjs';

function titleFor(runtimeState) {
  if (runtimeState === 'config-fatal') {
    return '配置无法读取';
  }
  if (runtimeState === 'needs-credential') {
    return '需要配置模型接入';
  }
  return '模型接入不可用';
}

export default function StartupIssue({
  issue,
  runtimeState,
  runtimeStale = false,
  retryPending = false,
  retryUnavailable = false,
  onConfigure,
  onRetry,
}) {
  if (!issue) {
    return null;
  }

  const layout = startupActionLayout(runtimeState || issue.kind, issue.kind, issue.retryable);

  return (
    <section
      className="event event-error startup-issue"
      data-runtime-state={runtimeState || issue.kind}
      role="alert"
    >
      <div className="event-label">启动检查</div>
      <h2 className="startup-title">{titleFor(runtimeState || issue.kind)}</h2>
      <div className="event-body">{issue.message}</div>
      {runtimeState === 'config-fatal' ? (
        <div className="event-hint">配置面板只读。请先修复配置文件，再点击重试重新读取。</div>
      ) : null}
      {runtimeStale ? (
        <div className="event-hint">新配置已保存，将在重试或下次发送时生效。</div>
      ) : null}
      <ErrorActions
        primary={layout.primary}
        retryDisabled={layout.retryDisabled || retryUnavailable}
        retryPending={retryPending}
        onConfigure={onConfigure}
        onRetry={onRetry}
      />
    </section>
  );
}
