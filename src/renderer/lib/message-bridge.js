const BRIDGE_KEY = '__makoMessageBridge';
const bridge = window[BRIDGE_KEY] || {
  listeners: new Set(),
  buffered: [],
  started: false,
  drained: false,
};
window[BRIDGE_KEY] = bridge;

// 多个 hook 各自订阅同一条 mako:message 通道。首批订阅者在同一次挂载中先后注册，
// 所以启动前缓冲的消息要回放给每一个订阅者（而不是被第一个订阅者独占），
// 直到首轮挂载结束后才清空缓冲。
export function startMessageBridge() {
  if (bridge.started || !window.mako || typeof window.mako.onMessage !== 'function') {
    return;
  }
  bridge.started = true;
  window.mako.onMessage((message) => {
    if (!bridge.drained) {
      bridge.buffered.push(message);
    }
    for (const listener of bridge.listeners) {
      listener(message);
    }
  });
}

export function subscribeMessages(listener) {
  bridge.listeners.add(listener);
  if (!bridge.drained) {
    for (const message of bridge.buffered) {
      listener(message);
    }
    queueMicrotask(scheduleDrain);
  }
  return () => {
    bridge.listeners.delete(listener);
  };
}

function scheduleDrain() {
  if (bridge.drained || bridge.drainScheduled) {
    return;
  }
  bridge.drainScheduled = true;
  // 等到首轮挂载的全部 effect 都注册完毕。
  setTimeout(() => {
    bridge.drained = true;
    bridge.buffered = [];
  }, 0);
}
