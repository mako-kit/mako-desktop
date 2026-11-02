import { useEffect, useState } from 'react';
import { subscribeMessages } from '../lib/message-bridge.js';

// main 启动自检的诊断（如 worker 缺失）。只显示，不据此判断任何业务结果。
export function useDiagnostics() {
  const [diagnostics, setDiagnostics] = useState([]);
  useEffect(
    () =>
      subscribeMessages((message) => {
        if (message && message.type === 'diagnostic' && message.code) {
          setDiagnostics((current) =>
            current.some((item) => item.code === message.code) ? current : [...current, message],
          );
        }
      }),
    [],
  );
  return diagnostics;
}
