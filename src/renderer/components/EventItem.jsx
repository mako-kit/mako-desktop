import MarkdownBody from './MarkdownBody.jsx';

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

export default function EventItem({ item, canConfirm, onDecide }) {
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
        <pre className="event-code">{formatArgs(item.args)}</pre>
      </article>
    );
  }

  if (item.kind === 'confirm') {
    const disabled = item.disabled === true || !canConfirm;
    return (
      <article className="event event-confirm" data-call-id={item.callId}>
        <EventLabel>需要确认</EventLabel>
        <div className="event-title">{item.tool}</div>
        <pre className="event-code">{formatArgs(item.args)}</pre>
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
      </article>
    );
  }

  if (item.kind === 'result') {
    const className = item.isError ? 'event event-result event-error' : 'event event-result';
    return (
      <article className={className}>
        <EventLabel>{item.isError ? '错误' : '结果'}</EventLabel>
        <div className="event-body">{item.summary}</div>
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
    return (
      <article className="event event-error">
        <EventLabel>错误</EventLabel>
        <div className="event-body">{item.message}</div>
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
