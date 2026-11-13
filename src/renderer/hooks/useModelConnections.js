import { useCallback, useEffect, useRef, useState } from 'react';

const EMPTY = Object.freeze({ currentId: null, connections: [] });

export function useModelConnections({ onNotice }) {
  const [view, setView] = useState(EMPTY);
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;

  const refresh = useCallback(async () => {
    try {
      const result = await window.mako.listModelConnections();
      if (!result || result.ok === false) {
        if (result?.message) noticeRef.current(result.message);
        return result || { ok: false };
      }
      setView({
        currentId: result.currentId || null,
        connections: Array.isArray(result.connections) ? result.connections : [],
      });
      return result;
    } catch (error) {
      noticeRef.current(error?.message || String(error));
      return { ok: false };
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function mutate(action) {
    const result = await action();
    if (!result || result.ok === false) {
      if (result?.configSaved) await refresh();
      if (result?.message) noticeRef.current(result.message);
      return result || { ok: false };
    }
    if (result.warning) noticeRef.current(result.warning);
    await refresh();
    return result;
  }

  return {
    ...view,
    refresh,
    readCredential: (id) => window.mako.readModelCredential(id),
    save: (payload) => mutate(() => window.mako.saveModelConnection(payload)),
    remove: (id) => mutate(() => window.mako.deleteModelConnection(id)),
    setCurrent: (id) => mutate(() => window.mako.setCurrentModelConnection(id)),
    deleteCredential: (id) => mutate(() => window.mako.deleteModelCredential(id)),
    fetchModels: (payload) => window.mako.fetchModels(payload),
  };
}
