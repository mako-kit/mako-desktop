import AttachmentTray from './AttachmentTray.jsx';

const actionLabels = {
  send: '发送',
  stop: '停止',
  stopping: '停止中',
  recovering: '恢复中',
  resume: '恢复',
};

const profileGroups = [
  { kind: 'chat', label: '对话' },
  { kind: 'image', label: '图像生成' },
  { kind: '3d', label: '3D 生成' },
];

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
  modelSnapshot = null,
  pendingModelSettings = null,
  connections = [],
  onModelSettings = () => {},
  modelSettingsPending = false,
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
  const selectedConnectionId = modelSnapshot?.connectionId || '';
  const selectedModel = pendingModelSettings?.model || modelSnapshot?.model || '';
  const selectedEffort =
    pendingModelSettings?.reasoningEffort || modelSnapshot?.requestedReasoningEffort || 'auto';
  const selectedConnection = connections.find((item) => item.id === selectedConnectionId);
  const reasoningSupported = selectedConnection?.reasoningEffortSupport === 'supported';
  const canAttachImages = imageSupport && selectedConnection?.imageInput === true;
  const attachmentHint = !imageSupport
    ? '添加图片（需在能力设置中开启 image_support）'
    : selectedConnection?.imageInput !== true
      ? '添加图片（当前模型 profile 未声明支持图片输入）'
      : '添加图片';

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
        <div className="composer-left-tools">
          <button
            id="attach-button"
            className="icon-button attach-button"
            type="button"
            aria-label={attachmentHint}
            title={attachmentHint}
            disabled={!canAttachImages || !canSubmit}
            onClick={onAttach}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <select
            className="composer-model-select"
            aria-label="模型 profile"
            disabled={!canSubmit || modelSettingsPending || connections.length === 0}
            value={selectedConnectionId}
            title={selectedConnection ? `${selectedConnection.name} · ${selectedModel}` : selectedModel}
            onChange={(event) => {
              const connection = connections.find((item) => item.id === event.target.value);
              if (!connection || connection.kind !== 'chat') return;
              const resetsReasoning =
                selectedEffort !== 'auto' && connection.reasoningEffortSupport !== 'supported';
              onModelSettings({
                connectionId: connection.id,
                model: connection.model,
                reasoningEffort: resetsReasoning ? 'auto' : selectedEffort,
                reasoningReset: resetsReasoning,
              });
            }}
          >
            {profileGroups.map((group) => {
              const profiles = connections.filter((connection) => connection.kind === group.kind);
              return profiles.length ? (
                <optgroup label={group.label} key={group.kind}>
                  {profiles.map((connection) => (
                    <option
                      value={connection.id}
                      key={connection.id}
                      disabled={connection.kind !== 'chat'}
                    >
                      {connection.name} · {connection.model}
                      {connection.kind !== 'chat' ? '（待接入）' : ''}
                    </option>
                  ))}
                </optgroup>
              ) : null;
            })}
          </select>
          {reasoningSupported ? (
            <select
              className="composer-reasoning-select"
              aria-label="推理强度"
              disabled={!canSubmit || modelSettingsPending || !modelSnapshot}
              value={selectedEffort}
              onChange={(event) => onModelSettings({
                connectionId: selectedConnectionId,
                model: selectedModel,
                reasoningEffort: event.target.value,
              })}
            >
              <option value="auto">自动</option>
              <option value="low">低</option>
              <option value="medium">中</option>
              <option value="high">高</option>
            </select>
          ) : null}
        </div>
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
