import { useEffect, useRef } from 'react';

export default function DestructiveConfirmDialog({ confirmation, onCancel, onConfirm }) {
  const cancelRef = useRef(null);

  useEffect(() => {
    if (!confirmation) return undefined;
    cancelRef.current?.focus();
    function handleKeyDown(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onCancel();
    }
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [confirmation, onCancel]);

  if (!confirmation) return null;

  return (
    <div
      className="destructive-confirm-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <section
        className="destructive-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="destructive-confirm-title"
        aria-describedby="destructive-confirm-description"
      >
        <div className="destructive-confirm-mark" aria-hidden="true">!</div>
        <div className="destructive-confirm-copy">
          <h3 id="destructive-confirm-title">{confirmation.title}</h3>
          <p id="destructive-confirm-description">{confirmation.description}</p>
        </div>
        <footer className="destructive-confirm-actions">
          <button ref={cancelRef} className="button" type="button" onClick={onCancel}>
            取消
          </button>
          <button className="button destructive-confirm-submit" type="button" onClick={onConfirm}>
            {confirmation.confirmLabel}
          </button>
        </footer>
      </section>
    </div>
  );
}
