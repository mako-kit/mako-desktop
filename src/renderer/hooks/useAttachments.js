import { useCallback, useEffect, useState } from 'react';
import { subscribeMessages } from '../lib/message-bridge.js';

// 待发送的图片附件：renderer 只持有 main 发的 token + 缩略图，拿不到也传不出文件路径。
export function useAttachments({ onNotice }) {
  const [items, setItems] = useState([]);
  const [imageSupport, setImageSupport] = useState(false);

  useEffect(() => {
    const unsubscribe = subscribeMessages((message) => {
      if (message && message.type === 'capabilities') {
        setImageSupport(Boolean(message.imageSupport));
      }
    });
    Promise.resolve(window.mako.getCapabilities?.())
      .then((result) => {
        if (result && result.ok !== false) {
          setImageSupport(Boolean(result.imageSupport));
        }
      })
      .catch(() => {});
    return unsubscribe;
  }, []);

  const pick = useCallback(async () => {
    try {
      const result = await window.mako.pickImages();
      if (!result || result.ok === false) {
        if (result?.message) {
          onNotice(result.message);
        }
        return;
      }
      const picked = Array.isArray(result.images) ? result.images : [];
      setItems((current) => [...current, ...picked]);
    } catch (err) {
      onNotice(err && err.message ? err.message : String(err));
    }
  }, [onNotice]);

  const remove = useCallback((token) => {
    setItems((current) => current.filter((item) => item.token !== token));
    Promise.resolve(window.mako.discardImage?.(token)).catch(() => {});
  }, []);

  // 发送时取走全部附件（token 在 main 侧一次性消费）。
  const takeAll = useCallback(() => {
    const taken = items;
    setItems([]);
    return taken;
  }, [items]);

  return { items, imageSupport, pick, remove, takeAll };
}
