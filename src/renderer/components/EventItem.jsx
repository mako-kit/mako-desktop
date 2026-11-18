import MarkdownBody from './MarkdownBody.jsx';
import ArtifactCards from './ArtifactCards.jsx';
import ErrorActions from './ErrorActions.jsx';
import { errorActionLayout, errorReasonLabel, hasStructuredError } from '../lib/errors.mjs';
import { hostToolStateLabels } from '../lib/tool-presentation.mjs';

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

function ArgsBlock({ args, label = '参数' }) {
  const text = formatArgs(args);
  return (
    <details className="event-args">
      <summary>{label}（{text.split('\n').length} 行）</summary>
      <pre className="event-code">{text}</pre>
    </details>
  );
}

function ToolMeta({ item }) {
  return (
    <div className="tool-meta">
      <span className="tool-kind">{item.toolTypeLabel || '工具'}</span>
      {item.target ? <code className="tool-target">{item.target}</code> : null}
      {item.hostState ? (
        <span className="tool-state" data-state={item.hostState}>
          {hostToolStateLabels[item.hostState] || item.hostState}
        </span>
      ) : null}
    </div>
  );
}

function ConfirmationFacts({ item }) {
  const args = item.args || {};
  if (item.toolType === 'exec') {
    return (
      <dl className="confirm-facts">
        <div><dt>程序</dt><dd><code>{String(args.program || '')}</code></dd></div>
        <div><dt>参数</dt><dd><code>{formatArgs(args.args || [])}</code></dd></div>
        <div><dt>目录</dt><dd><code>{String(args.cwd || '')}</code></dd></div>
        <div><dt>超时</dt><dd>{String(args.timeout_ms || '')} ms</dd></div>
      </dl>
    );
  }
  if (item.toolType === 'read' || item.toolType === 'write') {
    return <div className="confirm-target">文件目标：<code>{String(args.path || '')}</code></div>;
  }
  if (item.toolType === 'network') {
    return <div className="confirm-target">网络 origin：<code>{item.target}</code></div>;
  }
  return null;
}

export default function EventItem({
  item,
  canConfirm,
  onDecide,
  approvalModeLabel = '',
  onConfigure = () => {},
  onRetry = () => {},
  retryPending = false,
  retryUnavailable = false,
}) {
  if (item.kind === 'user') {
    return (
      <article className="event event-user" aria-label="你的消息">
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
      <article className="event event-assistant" aria-label="Mako 回复">
        <div className="assistant-label" aria-hidden="true"><span>m</span> Mako</div>
        <MarkdownBody text={item.text} />
        <ArtifactCards text={item.text} />
      </article>
    );
  }

  if (item.kind === 'action') {
    return (
      <article className="event event-action" data-call-id={item.callId} data-tool-type={item.toolType}>
        <EventLabel>工具请求</EventLabel>
        <div className="event-title">{item.tool}</div>
        <ToolMeta item={item} />
        <ArgsBlock args={item.args} />
      </article>
    );
  }

  if (item.kind === 'confirm') {
    const disabled = item.disabled === true || !canConfirm;
    return (
      <article className="event event-confirm" data-call-id={item.callId} data-tool-type={item.toolType}>
        <EventLabel>
          需要确认{approvalModeLabel ? <span className="event-meta"> · 审批模式：{approvalModeLabel}</span> : null}
        </EventLabel>
        <div className="event-title">{item.tool}</div>
        <ToolMeta item={item} />
        <ConfirmationFacts item={item} />
        <ArgsBlock args={item.args} label="完整参数" />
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
      <article
        className={className}
        data-call-id={item.callId}
        data-result={item.isError ? 'error' : 'ok'}
        data-tool-type={item.toolType}
      >
        <EventLabel>
          {item.isError ? '执行失败' : '执行成功'}
          {item.tool ? <span className="event-meta"> · {item.tool}</span> : null}
        </EventLabel>
        <ToolMeta item={{ ...item, hostState: item.fullResult ? 'completed' : undefined }} />
        <div className="event-body">{item.summary}</div>
        {item.fullResult ? <ArgsBlock args={item.fullResult} label="完整结果" /> : null}
        {item.isError && hasErrorReason ? (
          <div className="error-detail">
            <span>原因：{errorReasonLabel(item.errorReason) || '未知原因'}</span>
          </div>
        ) : null}
        {item.isError && !hasErrorReason ? (
          <div className="event-hint">core 版本过旧，缺少结构化错误原因</div>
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
    const layout = errorActionLayout(item.reason, item.retryable, item.httpStatus);
    return (
      <article className="event event-error">
        <EventLabel>错误</EventLabel>
        <div className="event-body">{item.message}</div>
        {structured ? (
          <div className="error-detail">
            <span>原因：{errorReasonLabel(item.reason, item.httpStatus)}</span>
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
