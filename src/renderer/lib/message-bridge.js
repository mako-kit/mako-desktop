const BRIDGE_KEY = '__makoMessageBridge';
const bridge = window[BRIDGE_KEY] || {
  listeners: new Set(),
  buffered: [],
  started: false,
};
window[BRIDGE_KEY] = bridge;

export function startMessageBridge() {
  if (bridge.started || !window.mako || typeof window.mako.onMessage !== 'function') {
    return;
  }
  bridge.started = true;
  window.mako.onMessage((message) => {
    if (bridge.listeners.size === 0) {
      bridge.buffered.push(message);
      return;
    }
    for (const listener of bridge.listeners) {
      listener(message);
    }
  });
}

export function subscribeMessages(listener) {
  bridge.listeners.add(listener);
  if (bridge.buffered.length > 0) {
    const pending = bridge.buffered.splice(0);
    for (const message of pending) {
      listener(message);
    }
  }
  return () => {
    bridge.listeners.delete(listener);
  };
}
