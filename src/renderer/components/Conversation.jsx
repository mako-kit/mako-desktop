import EventItem from './EventItem.jsx';
import MarkdownBody from './MarkdownBody.jsx';
import { conversationRows } from '../state/conversation.mjs';

export default function Conversation({
  items,
  streaming,
  loading,
  emptyStateDismissed,
  canConfirm,
  processActive,
  onDecide,
  conversationRef,
  approvalModeLabel = '',
  onConfigure = () => {},
  onRetry = () => {},
  retryPending = false,
  retryUnavailable = false,
}) {
  const rows = conversationRows(items, processActive);
  const renderItem = (item, result) => (
    <EventItem
      key={item.id}
      item={item}
      result={result}
      canConfirm={canConfirm}
      onDecide={onDecide}
      approvalModeLabel={approvalModeLabel}
      onConfigure={onConfigure}
      onRetry={onRetry}
      retryPending={retryPending}
      retryUnavailable={retryUnavailable}
    />
  );
  return (
    <main
      id="conversation"
      className="conversation"
      role="log"
      aria-live="polite"
      aria-busy={loading.visible ? 'true' : undefined}
      ref={conversationRef}
    >
      {!emptyStateDismissed ? (
        <div id="empty-state" className="empty-state">
          <p>把任务交给 mako。</p>
          <p className="muted">它会在工作区里读取、写入并执行需要你确认的动作。</p>
        </div>
      ) : null}

      {rows.map((row) => {
        if (row.kind !== 'process') return renderItem(row);
        const calls = row.calls.map(({ item, result }) => renderItem(item, result));
        return row.closed ? (
          <details className="generation-process" key={row.id}>
            <summary>生成过程 <span>{row.calls.length} 项</span></summary>
            {calls}
          </details>
        ) : (
          <section className="generation-process" aria-label="生成过程" key={row.id}>
            {calls}
          </section>
        );
      })}

      {streaming.text ? (
        <article className="event event-assistant streaming" aria-label="正在生成回复">
          <div className="assistant-label" aria-hidden="true"><span>m</span> Mako</div>
          <MarkdownBody text={streaming.text} />
          <span className="streaming-cursor" aria-hidden="true" />
        </article>
      ) : null}

      {loading.visible ? (
        <div className="event event-assistant loading" role="status" aria-live="polite">
          <span className="loading-brand" aria-hidden="true">V</span>
          <span>{loading.label}</span>
        </div>
      ) : null}
    </main>
  );
}
