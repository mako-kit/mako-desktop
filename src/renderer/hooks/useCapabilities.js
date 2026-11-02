import { useCallback, useEffect, useState } from 'react';
import { subscribeMessages } from '../lib/message-bridge.js';

// 能力视图来自共享配置（显示“配置了什么”，不是 core 实际装配结果）。
export function useCapabilities({ onNotice }) {
  const [view, setView] = useState(null);

  useEffect(() => {
    const unsubscribe = subscribeMessages((message) => {
      if (message && message.type === 'capabilities') {
        setView(message);
      }
    });
    Promise.resolve(window.mako.getCapabilities?.())
      .then((result) => {
        if (result && result.ok !== false) {
          setView(result);
        }
      })
      .catch(() => {});
    return unsubscribe;
  }, []);

  const setEnabled = useCallback(
    async (target, enabled) => {
      try {
        const result = await window.mako.setCapabilityEnabled(target, enabled);
        if (!result || result.ok === false) {
          onNotice(result?.message || '能力开关更新失败');
        } else if (!result.applied) {
          onNotice('已写入配置，当前回合结束后生效');
        }
      } catch (err) {
        onNotice(err && err.message ? err.message : String(err));
      }
    },
    [onNotice],
  );

  return { view, setEnabled };
}
