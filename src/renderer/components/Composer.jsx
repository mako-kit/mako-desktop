import { useEffect, useState } from 'react';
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
  const [modelDraft, setModelDraft] = useState(selectedModel);

  useEffect(() => {
    setModelDraft(selectedModel);
  }, [selectedConnectionId, selectedModel]);

  function applyModelDraft() {
    const model = modelDraft.trim();
    if (!model || !selectedConnectionId) {
      setModelDraft(selectedModel);
      return;
    }
    if (model !== selectedModel) {
      onModelSettings({
        connectionId: selectedConnectionId,
        model,
        reasoningEffort: selectedEffort,
      });
    }
  }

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
            aria-label={imageSupport ? '添加图片' : '添加图片（需在配置中开启 image_support）'}
            title={imageSupport ? '添加图片' : '添加图片（需在 ~/.mako/mako.config.json 开启 image_support）'}
            disabled={!imageSupport || !canSubmit}
            onClick={onAttach}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <div className="composer-model-control">
            <select
              className="composer-model-select"
              aria-label="模型连接"
              disabled={!canSubmit || modelSettingsPending || connections.length === 0}
              value={selectedConnectionId}
              title={selectedConnection ? `${selectedConnection.name} · ${selectedModel}` : selectedModel}
              onChange={(event) => {
                const connection = connections.find((item) => item.id === event.target.value);
                if (!connection) return;
                onModelSettings({
                  connectionId: connection.id,
                  model: connection.model,
                  reasoningEffort:
                    selectedEffort !== 'auto' && connection.reasoningEffortSupport !== 'supported'
                      ? 'auto'
                      : selectedEffort,
                });
              }}
            >
              {connections.map((connection) => (
                <option value={connection.id} key={connection.id}>
                  {connection.name}
                </option>
              ))}
            </select>
            <input
              className="composer-model-input"
              aria-label="模型"
              list="composer-model-options"
              value={modelDraft}
              disabled={!canSubmit || modelSettingsPending || !selectedConnectionId}
              spellCheck={false}
              onChange={(event) => setModelDraft(event.target.value)}
              onBlur={applyModelDraft}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  applyModelDraft();
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  setModelDraft(selectedModel);
                  event.currentTarget.blur();
                }
              }}
            />
            <datalist id="composer-model-options">
              {[...new Set(connections.map((connection) => connection.model))].map((model) => (
                <option value={model} key={model} />
              ))}
            </datalist>
          </div>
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
            <option value="low" disabled={!reasoningSupported}>低</option>
            <option value="medium" disabled={!reasoningSupported}>中</option>
            <option value="high" disabled={!reasoningSupported}>高</option>
          </select>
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
