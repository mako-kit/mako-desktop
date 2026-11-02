import MarkdownBody from './MarkdownBody.jsx';
import ErrorActions from './ErrorActions.jsx';
import { errorActionLayout, errorReasonLabel, hasStructuredError } from '../lib/errors.mjs';

function formatArgs(args) {
  try {
    const text = JSON.stringify(args, null, 2);
    return text === undefined ? String(args) : text;
  } catch (_err) {
    return String(args);
  }
}

function EventLabel({ children }) {
  return <div className="event-label">{children}</div>;
}

const decisionLabels = { approve: '已批准', reject: '已拒绝' };

function ArgsBlock({ args }) {
  const text = formatArgs(args);
  if (text.split('\n').length <= 12) {
    return <pre className="event-code">{text}</pre>;
  }
  return (
    <details className="event-args">
      <summary>参数（{text.split('\n').length} 行，点击展开）</summary>
      <pre className="event-code">{text}</pre>
    </details>
  );
}

export default function EventItem({
  item,
  canConfirm,
  onDecide,
  approvalModeLabel = '',
  workerMissing = false,
  onConfigure = () => {},
  onRetry = () => {},
  retryPending = false,
  retryUnavailable = false,
}) {
  if (item.kind === 'user') {
    return (
      <article className="event event-user">
        {item.source === 'queue' ? <div className="event-tag">来自队列</div> : null}
        {item.steer === 'injected' ? <div className="event-tag">已插入当前回合</div> : null}
        {Array.isArray(item.images) && item.images.length > 0 ? (
          <ul className="event-images">
            {item.images.map((image, index) => (
              <li key={`${image.name}-${index}`}>
                {image.thumbnail ? <img src={image.thumbnail} alt={image.name} /> : <span>{image.name}</span>}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="event-body">{item.text}</div>
      </article>
    );
  }

  if (item.kind === 'assistant') {
    return (
      <article className="event event-assistant">
        <MarkdownBody text={item.text} />
      </article>
    );
  }

  if (item.kind === 'action') {
    return (
      <article className="event event-action" data-call-id={item.callId}>
        <EventLabel>动作</EventLabel>
        <div className="event-title">{item.tool}</div>
        <ArgsBlock args={item.args} />
      </article>
    );
  }

  if (item.kind === 'confirm') {
    const disabled = item.disabled === true || !canConfirm;
    return (
      <article className="event event-confirm" data-call-id={item.callId}>
        <EventLabel>
          需要确认{approvalModeLabel ? <span className="event-meta"> · 审批模式：{approvalModeLabel}</span> : null}
        </EventLabel>
        <div className="event-title">{item.tool}</div>
        <ArgsBlock args={item.args} />
        <div className="event-meta">call_id：{item.callId}</div>
        {item.decision ? (
          <div className="confirm-decision" data-decision={item.decision}>
            {decisionLabels[item.decision] || item.decision}
          </div>
        ) : (
          <div className="confirm-actions">
            <button
              className="button primary"
              type="button"
              data-confirm="approve"
              disabled={disabled}
              onClick={() => onDecide(item.callId, 'approve')}
            >
              批准
            </button>
            <button
              className="button danger"
              type="button"
              data-confirm="reject"
              disabled={disabled}
              onClick={() => onDecide(item.callId, 'reject')}
            >
              拒绝
            </button>
          </div>
        )}
      </article>
    );
  }

  if (item.kind === 'result') {
    const className = item.isError ? 'event event-result event-error' : 'event event-result';
    const hasErrorReason =
      Object.prototype.hasOwnProperty.call(item, 'errorReason') &&
      item.errorReason !== undefined &&
      item.errorReason !== null;
    return (
      <article className={className} data-call-id={item.callId} data-result={item.isError ? 'error' : 'ok'}>
        <EventLabel>
          {item.isError ? '执行失败' : '执行成功'}
          {item.tool ? <span className="event-meta"> · {item.tool}</span> : null}
        </EventLabel>
        <div className="event-body">{item.summary}</div>
        {item.isError && hasErrorReason ? (
          <div className="error-detail">
            <span>原因：{errorReasonLabel(item.errorReason) || '未知原因'}</span>
          </div>
        ) : null}
        {item.isError && !hasErrorReason ? (
          <div className="event-hint">core 版本过旧，缺少结构化错误原因</div>
        ) : null}
        {item.isError && workerMissing ? (
          <div className="event-hint">可能原因：未找到 mako-worker（见顶部提示）</div>
        ) : null}
      </article>
    );
  }

  if (item.kind === 'done') {
    return (
      <article className="event event-done">
        <div className="event-label">完成 · {item.turns} 轮</div>
      </article>
    );
  }

  if (item.kind === 'error') {
    const structured = hasStructuredError(item);
    const layout = errorActionLayout(item.reason, item.retryable);
    return (
      <article className="event event-error">
        <EventLabel>错误</EventLabel>
        <div className="event-body">{item.message}</div>
        {structured ? (
          <div className="error-detail">
            <span>原因：{errorReasonLabel(item.reason)}</span>
            {item.httpStatus !== undefined && item.httpStatus !== null ? (
              <span className="event-meta">HTTP {item.httpStatus}</span>
            ) : null}
          </div>
        ) : (
          <div className="event-hint">core 版本过旧，缺少结构化错误原因</div>
        )}
        <ErrorActions
          primary={layout.primary}
          retryDisabled={layout.retryDisabled || retryUnavailable}
          retryPending={retryPending}
          onConfigure={onConfigure}
          onRetry={onRetry}
        />
      </article>
    );
  }

  if (item.kind === 'notice') {
    return (
      <article className="event event-notice">
        <EventLabel>提示</EventLabel>
        <div className="event-body">{item.message}</div>
      </article>
    );
  }

  return null;
}
