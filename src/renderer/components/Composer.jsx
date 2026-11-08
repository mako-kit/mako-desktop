import AttachmentTray from './AttachmentTray.jsx';

const actionLabels = {
  send: '发送',
  stop: '停止',
  stopping: '停止中',
  recovering: '恢复中',
  resume: '恢复',
};

function SendIcon() {
  return (
    <svg className="icon action-icon icon-send" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg className="icon action-icon icon-stop" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="7" y="7" width="10" height="10" rx="1.5" />
    </svg>
  );
}

function ResumeIcon() {
  return (
    <svg className="icon action-icon icon-resume" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M8 5.5v13l10-6.5-10-6.5Z" />
    </svg>
  );
}

export default function Composer({
  draft,
  onDraftChange,
  onSubmit,
  onStop,
  onResume,
  actionMode,
  actionDisabled,
  canSubmit,
  inputRef,
  canType = canSubmit,
  running = false,
  onSteer = () => {},
  onEnqueue = () => {},
  attachments = [],
  imageSupport = false,
  onAttach = () => {},
  onRemoveAttachment = () => {},
}) {
  function handleKeyDown(event) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    if (event.metaKey || event.ctrlKey) {
      onEnqueue();
    } else if (running) {
      onSteer();
    } else {
      onSubmit();
    }
  }

  function handleAction() {
    if (actionMode === 'stop') {
      onStop();
    } else if (actionMode === 'resume') {
      onResume();
    } else {
      onSubmit();
    }
  }

  const actionLabel = actionLabels[actionMode];

  return (
    <form
      id="composer"
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <AttachmentTray items={attachments} onRemove={onRemoveAttachment} disabled={!canSubmit} />
      <textarea
        id="input"
        rows={2}
        placeholder={running ? '回合进行中：Enter 插入当前回合，⌘Enter 排队' : '给 mako 一个任务…'}
        disabled={!canType}
        value={draft}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={handleKeyDown}
        ref={inputRef}
      />
      <div className="composer-toolbar">
        <button
          id="attach-button"
          className="icon-button attach-button"
          type="button"
          aria-label={imageSupport ? '添加图片' : '添加图片（需在配置中开启 image_support）'}
          title={imageSupport ? '添加图片' : '添加图片（需在 ~/.mako/mako.config.json 开启 image_support）'}
          disabled={!imageSupport || !canSubmit}
          onClick={onAttach}
        >
          <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        {running ? (
          <div className="composer-running-actions">
            <button
              id="steer-button"
              className="button"
              type="button"
              title="插入当前回合（Enter）"
              disabled={!draft.trim()}
              onClick={onSteer}
            >
              插入
            </button>
            <button
              id="enqueue-button"
              className="button"
              type="button"
              title="排到当前回合之后（⌘Enter）"
              disabled={!draft.trim()}
              onClick={onEnqueue}
            >
              排队
            </button>
          </div>
        ) : null}
        <button
          id="action-button"
          className="action-button"
          type="button"
          data-mode={actionMode}
          aria-label={actionLabel}
          title={actionLabel}
          disabled={actionDisabled}
          onClick={handleAction}
        >
          <SendIcon />
          <StopIcon />
          <ResumeIcon />
          <span className="action-label">{actionLabel}</span>
        </button>
      </div>
    </form>
  );
}
