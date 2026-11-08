import { formatCreatedAt, taskStatusLabel } from '../lib/labels.mjs';
import { usePopover } from '../hooks/usePopover.js';

function SessionsIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M5 6h14M5 12h14M5 18h9" />
    </svg>
  );
}

export default function SessionPanel({ sessions, busy, onCreate, onActivate }) {
  const popover = usePopover();

  function activate(id) {
    onActivate(id).then((result) => {
      if (!result || result.ok !== false) {
        popover.setOpen(false);
      }
    });
  }

  function create() {
    onCreate().then((result) => {
      if (!result || result.ok !== false) {
        popover.setOpen(false);
      }
    });
  }

  const switchHint = busy ? '当前回合进行中，结束或取消后才能切换' : '';

  return (
    <div className="sidebar-sessions">
      <button
        id="sessions-button"
        className="icon-button"
        type="button"
        aria-label="会话"
        title="会话"
        aria-controls="sessions-panel"
        aria-expanded={popover.open}
        onClick={popover.toggle}
        ref={popover.buttonRef}
      >
        <SessionsIcon />
      </button>
      <section
        id="sessions-panel"
        className="sessions-panel"
        aria-label="会话"
        hidden={!popover.open}
        ref={popover.panelRef}
      >
        <div className="sessions-header">
          <span>会话</span>
          <button
            id="session-create"
            className="button"
            type="button"
            disabled={busy}
            title={switchHint || '新建会话'}
            onClick={create}
          >
            新建
          </button>
        </div>
        <ul className="sessions-list">
          {sessions.map((session) => (
            <li key={session.id}>
              <button
                className={session.active ? 'session-row active' : 'session-row'}
                type="button"
                data-session-id={session.id}
                aria-current={session.active ? 'true' : undefined}
                disabled={!session.active && busy}
                title={!session.active && busy ? switchHint : session.name}
                onClick={() => (session.active ? popover.setOpen(false) : activate(session.id))}
              >
                <span className="session-name">{session.name}</span>
                {session.modelSnapshot ? (
                  <span className="session-model">
                    {session.modelSnapshot.connectionName} · {session.modelSnapshot.model}
                  </span>
                ) : null}
                <span className="session-meta">
                  {session.active ? taskStatusLabel(session.status) || '当前' : formatCreatedAt(session.createdAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <p className="sessions-note">切换后不显示旧对话：core 暂不提供历史回放。</p>
      </section>
    </div>
  );
}
