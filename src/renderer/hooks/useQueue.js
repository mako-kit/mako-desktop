import { useCallback, useEffect, useState } from 'react';
import { subscribeMessages } from '../lib/message-bridge.js';

// 输入队列只显示 core 的快照（mako_queue_snapshot 是唯一真相），renderer 不自己增删。
export function useQueue({ onNotice }) {
  const [items, setItems] = useState([]);

  useEffect(
    () =>
      subscribeMessages((message) => {
        if (!message) {
          return;
        }
        if (message.type === 'queue') {
          setItems(Array.isArray(message.items) ? message.items : []);
        } else if (message.type === 'session-switched') {
          setItems([]);
        }
      }),
    [],
  );

  const cancel = useCallback(
    async (id) => {
      try {
        const result = await window.mako.cancelQueued(id);
        if (!result || result.ok === false) {
          onNotice(result?.message || '取消排队失败');
        } else if (!result.removed) {
          onNotice(`队列 #${id} 已开始执行或不存在`);
        }
      } catch (err) {
        onNotice(err && err.message ? err.message : String(err));
      }
    },
    [onNotice],
  );

  return { items, cancel };
}
