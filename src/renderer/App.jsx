import { useEffect, useReducer, useRef, useState } from 'react';
import ApprovalModeSelect from './components/ApprovalModeSelect.jsx';
import CapabilitiesPanel from './components/CapabilitiesPanel.jsx';
import Composer from './components/Composer.jsx';
import DiagnosticBanner from './components/DiagnosticBanner.jsx';
import Conversation from './components/Conversation.jsx';
import ModelAccessPanel from './components/ModelAccessPanel.jsx';
import QueuePanel from './components/QueuePanel.jsx';
import SessionPanel from './components/SessionPanel.jsx';
import Sidebar from './components/Sidebar.jsx';
import StartupIssue from './components/StartupIssue.jsx';
import TitleBar from './components/TitleBar.jsx';
import { useAttachments } from './hooks/useAttachments.js';
import { useCapabilities } from './hooks/useCapabilities.js';
import { useDiagnostics } from './hooks/useDiagnostics.js';
import { useQueue } from './hooks/useQueue.js';
import { useModelConnections } from './hooks/useModelConnections.js';
import { useSessions } from './hooks/useSessions.js';
import { useTheme } from './hooks/useTheme.js';
import { approvalModeLabels, phaseLabels, taskStatusLabel } from './lib/labels.mjs';
import { subscribeMessages } from './lib/message-bridge.js';
import { conversationReducer, initialConversationState } from './state/conversation.mjs';

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

export default function App({ initialTheme }) {
  const [state, dispatch] = useReducer(conversationReducer, initialConversationState);
  const [draft, setDraft] = useState('');
  const [actionPending, setActionPending] = useState(false);
  const [modelPanelOpen, setModelPanelOpen] = useState(false);
  const [modelRetryPending, setModelRetryPending] = useState(false);
  const [modelSettingsPending, setModelSettingsPending] = useState(false);
  const {
    preference: themePreference,
    setPreference: setThemePreference,
    accent: accentPreference,
    setAccent: setAccentPreference,
  } = useTheme(initialTheme);

  const inputRef = useRef(null);
  const conversationRef = useRef(null);
  const submittingRef = useRef(false);
  const actionPendingRef = useRef(false);
  const decidedRef = useRef(new Set());

  const {
    phase,
    items,
    streaming,
    loading,
    emptyStateDismissed,
    runtimeState,
    runtimeStale,
    startupIssue,
  } = state;
  const busy = phase === 'running' || phase === 'cancelling' || phase === 'recovering';
  const fatal = phase === 'fatal';
  const canSubmit =
    runtimeState === 'ready' &&
    !busy &&
    !fatal &&
    phase !== 'starting' &&
    phase !== 'needs-resume';
  const running = phase === 'running';
  const canType = canSubmit || running;
  const actionMode =
    phase === 'running'
      ? 'stop'
      : phase === 'cancelling'
        ? 'stopping'
        : phase === 'recovering'
          ? 'recovering'
          : phase === 'needs-resume'
            ? 'resume'
            : 'send';
  const actionDisabled =
    actionPending ||
    (actionMode === 'send'
      ? phase !== 'idle' || !draft.trim()
      : actionMode === 'stop'
        ? phase !== 'running'
        : actionMode === 'stopping' || actionMode === 'recovering');

  useEffect(() => {
    function handleMessage(message) {
      if (!message || typeof message !== 'object') {
        return;
      }
      if (message.type === 'event') {
        dispatch({ type: 'event', envelope: message.envelope });
      } else if (message.type === 'host-tool-state') {
        dispatch({ type: 'host-tool-state', state: message });
      } else if (message.type === 'state') {
        dispatch({ type: 'state', state: message });
      } else if (message.type === 'notice' && message.message) {
        dispatch({ type: 'notice', message: message.message });
      } else if (message.type === 'session-switched') {
        dispatch({ type: 'session-switched', sessionId: message.sessionId });
      } else if (message.type === 'steer') {
        dispatch({ type: 'steer', outcome: message.outcome, text: message.text, id: message.id, message: message.message });
      } else if (message.type === 'run-started') {
        dispatch({ type: 'run-started', goal: message.goal });
      }
    }

    return subscribeMessages(handleMessage);
  }, []);

  useEffect(() => {
    submittingRef.current = false;
    actionPendingRef.current = false;
    if (phase === 'running') {
      decidedRef.current.clear();
    }
    setActionPending(false);
  }, [phase]);

  useEffect(() => {
    if (canSubmit && document.activeElement !== inputRef.current) {
      inputRef.current?.focus();
    }
  }, [canSubmit]);

  useEffect(() => {
    const node = conversationRef.current;
    if (!node) {
      return undefined;
    }
    const frame = requestAnimationFrame(() => {
      node.scrollTop = node.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [items.length, streaming.text, loading.visible, loading.label]);

  function appendNotice(message) {
    dispatch({ type: 'notice', message });
  }

  const noticeRef = useRef(appendNotice);
  noticeRef.current = appendNotice;
  const sessions = useSessions({ onNotice: (message) => noticeRef.current(message) });
  const attachments = useAttachments({ onNotice: (message) => noticeRef.current(message) });
  const queue = useQueue({ onNotice: (message) => noticeRef.current(message) });
  const diagnostics = useDiagnostics();
  const capabilities = useCapabilities({ onNotice: (message) => noticeRef.current(message) });
  const modelConnections = useModelConnections({
    onNotice: (message) => noticeRef.current(message),
  });

  async function updateModelSettings(settings) {
    if (!sessions.active || modelSettingsPending) return { ok: false };
    setModelSettingsPending(true);
    try {
      const { reasoningReset = false, ...requested } = settings;
      const result = await sessions.setModelSettings({
        sessionId: sessions.active.id,
        ...requested,
      });
      if (reasoningReset && result?.ok) {
        appendNotice('所选模型未声明支持推理强度；切换后不会发送 reasoning 参数');
      }
      if (result?.pending) appendNotice('模型设置将在下一条消息生效');
      return result;
    } finally {
      setModelSettingsPending(false);
    }
  }

  // 运行中输入的两种去向：steer 插入当前回合（结果由 main 推送 steer 消息显示），或排队。
  async function steer() {
    const text = draft.trim();
    if (!text || !running) {
      return;
    }
    setDraft('');
    try {
      const result = await window.mako.steer(text);
      if (result && result.outcome === 'rejected') {
        setDraft((current) => current || text);
      }
    } catch (err) {
      setDraft((current) => current || text);
      appendNotice(errorMessage(err));
    }
  }

  async function enqueue() {
    const text = draft.trim();
    if (!text) {
      return;
    }
    setDraft('');
    try {
      const result = await window.mako.enqueue(text);
      if (!result || result.ok === false) {
        setDraft((current) => current || text);
        appendNotice(result?.message || '排队失败');
      }
    } catch (err) {
      setDraft((current) => current || text);
      appendNotice(errorMessage(err));
    }
  }

  function send() {
    if (submittingRef.current) {
      return;
    }
    const text = draft.trim();
    if (!text || phase !== 'idle') {
      return;
    }
    submittingRef.current = true;
    setDraft('');
    const images = attachments.takeAll();
    dispatch({ type: 'user', text, images });
    dispatch({ type: 'loading', label: '思考中…' });

    let request;
    try {
      request = Promise.resolve(
        window.mako.submit(
          text,
          images.map((image) => image.token),
        ),
      );
    } catch (err) {
      submittingRef.current = false;
      dispatch({ type: 'refresh-loading' });
      appendNotice(errorMessage(err));
      return;
    }
    request
      .then((result) => {
        if (!result || result.ok === false) {
          submittingRef.current = false;
          dispatch({ type: 'refresh-loading' });
        }
      })
      .catch((err) => {
        submittingRef.current = false;
        dispatch({ type: 'refresh-loading' });
        appendNotice(errorMessage(err));
      });
  }

  function stop() {
    if (phase !== 'running' || actionPendingRef.current) {
      return;
    }
    actionPendingRef.current = true;
    setActionPending(true);
    let request;
    try {
      request = Promise.resolve(window.mako.cancel());
    } catch (err) {
      actionPendingRef.current = false;
      setActionPending(false);
      appendNotice(errorMessage(err));
      return;
    }
    request
      .then((result) => {
        if (!result || result.ok === false) {
          actionPendingRef.current = false;
          setActionPending(false);
        }
      })
      .catch((err) => {
        actionPendingRef.current = false;
        setActionPending(false);
        appendNotice(errorMessage(err));
      });
  }

  function resume() {
    if (phase !== 'needs-resume' || actionPendingRef.current) {
      return;
    }
    actionPendingRef.current = true;
    setActionPending(true);
    let request;
    try {
      request = Promise.resolve(window.mako.resume());
    } catch (err) {
      actionPendingRef.current = false;
      setActionPending(false);
      appendNotice(errorMessage(err));
      return;
    }
    request
      .then((result) => {
        if (!result || result.ok === false) {
          actionPendingRef.current = false;
          setActionPending(false);
        }
      })
      .catch((err) => {
        actionPendingRef.current = false;
        setActionPending(false);
        appendNotice(errorMessage(err));
      });
  }

  async function decide({ id, runId, callId }, decision) {
    if (decidedRef.current.has(id)) {
      return;
    }
    decidedRef.current.add(id);
    try {
      const result = await window.mako.decide(callId, decision);
      if (result?.ok === false) {
        decidedRef.current.delete(id);
        return;
      }
      dispatch({ type: 'decide', callId, runId, decision });
    } catch (err) {
      decidedRef.current.delete(id);
      appendNotice(errorMessage(err));
    }
  }

  async function retryModel() {
    if (modelRetryPending) {
      return;
    }
    setModelRetryPending(true);
    try {
      const result = await window.mako.retryModelAccess();
      if (result && result.action === 'requires-cancel') {
        appendNotice(result.message || '当前回合仍在进行，请先停止后再重试');
        return;
      }
      if (!result || result.ok === false) {
        appendNotice(result?.message || '重试失败');
        return;
      }
      if (result.action === 'restarted') {
        appendNotice(result.message || '运行时已重建；core 不重放历史');
        return;
      }
      if (result.action === 'submitted') {
        appendNotice(result.message || '已重放最近目标');
        if (result.imagesDropped) {
          appendNotice('图片需重新附加');
        }
      }
    } catch (err) {
      appendNotice(errorMessage(err));
    } finally {
      setModelRetryPending(false);
    }
  }

  return (
    <div className="app-shell">
      <TitleBar
        sessionName={sessions.active ? sessions.active.name : ''}
        statusText={
          busy || phase === 'needs-resume' || fatal
            ? phaseLabels[phase]
            : taskStatusLabel(sessions.active?.status) || phaseLabels[phase] || ''
        }
      />
      <Sidebar
        phase={phase}
        statusLabel={phaseLabels[phase] || phase}
        themePreference={themePreference}
        onThemeChange={setThemePreference}
        accentPreference={accentPreference}
        onAccentChange={setAccentPreference}
        settingsExtra={
          <>
            <ApprovalModeSelect
              session={sessions.active}
              pending={sessions.pendingReconfigure}
              onChange={(id, mode) => sessions.setApprovalMode(id, mode)}
            />
            <CapabilitiesPanel view={capabilities.view} />
            <button
              className="button settings-model-button"
              type="button"
              onClick={() => setModelPanelOpen(true)}
            >
              模型连接
            </button>
          </>
        }
        sessionsSlot={
          <SessionPanel
            sessions={sessions.sessions}
            busy={busy || phase === 'starting'}
            onCreate={() => sessions.create()}
            onActivate={(id) => sessions.activate(id)}
          />
        }
      />
      <div className="workspace">
        <div className="chat-column">
          <DiagnosticBanner diagnostics={diagnostics} />
          <StartupIssue
            issue={startupIssue}
            runtimeState={runtimeState}
            runtimeStale={runtimeStale}
            retryPending={modelRetryPending}
            retryUnavailable={busy || modelRetryPending}
            onConfigure={() => setModelPanelOpen(true)}
            onRetry={retryModel}
          />
          <Conversation
            items={items}
            streaming={streaming}
            loading={loading}
            emptyStateDismissed={emptyStateDismissed || Boolean(startupIssue)}
            canConfirm={phase === 'running'}
            processActive={busy}
            onDecide={decide}
            approvalModeLabel={approvalModeLabels[sessions.active?.effectiveApprovalMode] || ''}
            conversationRef={conversationRef}
            onConfigure={() => setModelPanelOpen(true)}
            onRetry={retryModel}
            retryPending={modelRetryPending}
            retryUnavailable={busy || modelRetryPending}
          />
          <QueuePanel items={queue.items} onCancel={queue.cancel} />
          <Composer
            draft={draft}
            onDraftChange={setDraft}
            onSubmit={send}
            onStop={stop}
            onResume={resume}
            actionMode={actionMode}
            actionDisabled={actionDisabled}
            canSubmit={canSubmit}
            canType={canType}
            running={running}
            onSteer={steer}
            onEnqueue={enqueue}
            inputRef={inputRef}
            attachments={attachments.items}
            imageSupport={attachments.imageSupport}
            onAttach={attachments.pick}
            onRemoveAttachment={attachments.remove}
            modelSnapshot={sessions.active?.modelSnapshot}
            pendingModelSettings={sessions.active?.pendingModelSettings}
            connections={modelConnections.connections}
            onModelSettings={updateModelSettings}
            modelSettingsPending={modelSettingsPending}
          />
        </div>
      </div>
      <ModelAccessPanel
        open={modelPanelOpen}
        onClose={() => setModelPanelOpen(false)}
        view={modelConnections}
        actions={modelConnections}
      />
    </div>
  );
}
