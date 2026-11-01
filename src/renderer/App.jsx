import { useEffect, useReducer, useRef, useState } from 'react';
import Composer from './components/Composer.jsx';
import Conversation from './components/Conversation.jsx';
import Sidebar from './components/Sidebar.jsx';
import TitleBar from './components/TitleBar.jsx';
import { useTheme } from './hooks/useTheme.js';
import { subscribeMessages } from './lib/message-bridge.js';
import { conversationReducer, initialConversationState } from './state/conversation.mjs';

const statusLabels = {
  starting: '启动中',
  idle: '就绪',
  running: '执行中',
  cancelling: '取消中',
  'needs-resume': '待恢复',
  recovering: '恢复中',
  fatal: '不可用',
};

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

export default function App({ initialTheme }) {
  const [state, dispatch] = useReducer(conversationReducer, initialConversationState);
  const [draft, setDraft] = useState('');
  const [actionPending, setActionPending] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { preference: themePreference, setPreference: setThemePreference } = useTheme(initialTheme);

  const inputRef = useRef(null);
  const conversationRef = useRef(null);
  const settingsButtonRef = useRef(null);
  const settingsPanelRef = useRef(null);
  const themeSelectRef = useRef(null);
  const submittingRef = useRef(false);
  const actionPendingRef = useRef(false);
  const decidedRef = useRef(new Set());

  const { phase, items, streaming, loading, fatalMessage, emptyStateDismissed } = state;
  const busy = phase === 'running' || phase === 'cancelling' || phase === 'recovering';
  const fatal = phase === 'fatal';
  const canSubmit = !busy && !fatal && phase !== 'starting' && phase !== 'needs-resume';
  const actionMode = busy ? 'stop' : phase === 'needs-resume' ? 'resume' : 'send';
  const actionDisabled =
    actionPending ||
    (actionMode === 'send'
      ? phase !== 'idle' || !draft.trim()
      : actionMode === 'stop'
        ? phase !== 'running'
        : false);

  useEffect(() => {
    function handleMessage(message) {
      if (!message || typeof message !== 'object') {
        return;
      }
      if (message.type === 'event') {
        dispatch({ type: 'event', envelope: message.envelope });
      } else if (message.type === 'state') {
        dispatch({ type: 'state', state: message });
      } else if (message.type === 'notice' && message.message) {
        dispatch({ type: 'notice', message: message.message });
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

  useEffect(() => {
    if (!settingsOpen) {
      return undefined;
    }
    const frame = requestAnimationFrame(() => themeSelectRef.current?.focus());

    function handleClick(event) {
      const target = event.target;
      if (settingsPanelRef.current?.contains(target)) {
        return;
      }
      if (settingsButtonRef.current?.contains(target)) {
        return;
      }
      setSettingsOpen(false);
    }

    function handleKeyDown(event) {
      if (event.key !== 'Escape') {
        return;
      }
      setSettingsOpen(false);
      settingsButtonRef.current?.focus();
    }

    document.addEventListener('click', handleClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('click', handleClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [settingsOpen]);

  function appendNotice(message) {
    dispatch({ type: 'notice', message });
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
    dispatch({ type: 'user', text });
    dispatch({ type: 'loading', label: '思考中…' });

    let request;
    try {
      request = Promise.resolve(window.mako.submit(text));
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

  function decide(callId, decision) {
    if (decidedRef.current.has(callId)) {
      return;
    }
    decidedRef.current.add(callId);
    dispatch({ type: 'decide', callId });
    dispatch({ type: 'loading', label: '思考中…' });
    let request;
    try {
      request = Promise.resolve(window.mako.decide(callId, decision));
    } catch (err) {
      appendNotice(errorMessage(err));
      return;
    }
    request.catch((err) => appendNotice(errorMessage(err)));
  }

  function toggleSettings() {
    setSettingsOpen((open) => !open);
  }

  return (
    <div className="app-shell">
      <TitleBar />
      <Sidebar
        phase={phase}
        statusLabel={statusLabels[phase] || phase}
        settingsOpen={settingsOpen}
        onToggleSettings={toggleSettings}
        settingsButtonRef={settingsButtonRef}
        settingsPanelRef={settingsPanelRef}
        themeSelectRef={themeSelectRef}
        themePreference={themePreference}
        onThemeChange={setThemePreference}
      />
      <div className="workspace">
        {fatal ? (
          <section id="fatal-panel" className="fatal-panel">
            <h2>无法启动</h2>
            <p>{fatalMessage}</p>
          </section>
        ) : (
          <div className="chat-column">
            <Conversation
              items={items}
              streaming={streaming}
              loading={loading}
              emptyStateDismissed={emptyStateDismissed}
              canConfirm={phase === 'running'}
              onDecide={decide}
              conversationRef={conversationRef}
            />
            <Composer
              draft={draft}
              onDraftChange={setDraft}
              onSubmit={send}
              onStop={stop}
              onResume={resume}
              actionMode={actionMode}
              actionDisabled={actionDisabled}
              canSubmit={canSubmit}
              inputRef={inputRef}
            />
          </div>
        )}
      </div>
    </div>
  );
}
