import { useEffect, useRef, useState } from 'react';

// 侧栏弹层的共用开合逻辑：点外部关闭、Esc 关闭并把焦点还给触发按钮。
export function usePopover({ focusRef } = {}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef(null);
  const panelRef = useRef(null);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const frame = requestAnimationFrame(() => focusRef?.current?.focus());

    function handleClick(event) {
      const target = event.target;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    }

    function handleKeyDown(event) {
      if (event.key !== 'Escape') {
        return;
      }
      setOpen(false);
      buttonRef.current?.focus();
    }

    document.addEventListener('click', handleClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('click', handleClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, focusRef]);

  return {
    open,
    setOpen,
    toggle: () => setOpen((value) => !value),
    buttonRef,
    panelRef,
  };
}
