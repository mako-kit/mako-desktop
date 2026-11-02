export default function QueuePanel({ items, onCancel }) {
  if (items.length === 0) {
    return null;
  }
  return (
    <section id="queue-panel" className="queue-panel" aria-label="排队中的输入">
      <div className="queue-header">
        <span>排队中 · {items.length}</span>
        <span className="queue-note">当前回合结束后依次执行；重启后清空</span>
      </div>
      <ol className="queue-list">
        {items.map((item) => (
          <li key={item.id} className="queue-item" data-queue-id={item.id}>
            <span className="queue-id">#{item.id}</span>
            <span className="queue-goal">{item.goal}</span>
            <button
              className="button"
              type="button"
              data-queue-cancel={item.id}
              onClick={() => onCancel(item.id)}
            >
              取消
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
