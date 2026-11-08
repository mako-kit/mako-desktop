import { useCallback, useEffect, useState } from 'react';
import { subscribeMessages } from '../lib/message-bridge.js';

const EMPTY = Object.freeze({ activeId: null, sessions: [], pendingReconfigure: false });

function pickList(message) {
  return {
    activeId: message.activeId ?? null,
    sessions: Array.isArray(message.sessions) ? message.sessions : [],
    pendingReconfigure: Boolean(message.pendingReconfigure),
  };
}

// 会话列表完全来自 main 推送（registry + 当前会话的 core 状态）；renderer 不缓存会话内容。
export function useSessions({ onNotice }) {
  const [list, setList] = useState(EMPTY);

  useEffect(() => {
    const unsubscribe = subscribeMessages((message) => {
      if (message && message.type === 'sessions') {
        setList(pickList(message));
      }
    });
    Promise.resolve(window.mako.listSessions?.())
      .then((result) => {
        if (result && result.ok !== false && Array.isArray(result.sessions)) {
          setList(pickList(result));
        }
      })
      .catch(() => {});
    return unsubscribe;
  }, []);

  const call = useCallback(
    async (invoke) => {
      try {
        const result = await invoke();
        if (result && result.ok === false && result.message) {
          onNotice(result.message);
        }
        return result;
      } catch (err) {
        onNotice(err && err.message ? err.message : String(err));
        return { ok: false };
      }
    },
    [onNotice],
  );

  const active = list.sessions.find((session) => session.id === list.activeId) || null;

  return {
    ...list,
    active,
    create: (name) => call(() => window.mako.createSession(name)),
    activate: (id) => call(() => window.mako.activateSession(id)),
    setApprovalMode: (id, mode) => call(() => window.mako.setApprovalMode(id, mode)),
    setModelSettings: (payload) => call(() => window.mako.setSessionModelSettings(payload)),
  };
}
