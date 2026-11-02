function formatSize(bytes) {
  if (!bytes) {
    return '';
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function AttachmentTray({ items, onRemove, disabled }) {
  if (items.length === 0) {
    return null;
  }
  return (
    <ul id="attachment-tray" className="attachment-tray" aria-label="待发送的图片">
      {items.map((item) => (
        <li key={item.token} className="attachment" title={`${item.name} ${formatSize(item.size)}`}>
          {item.thumbnail ? (
            <img src={item.thumbnail} alt={item.name} />
          ) : (
            <span className="attachment-fallback">{item.name}</span>
          )}
          <button
            className="attachment-remove"
            type="button"
            aria-label={`移除 ${item.name}`}
            disabled={disabled}
            onClick={() => onRemove(item.token)}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}
