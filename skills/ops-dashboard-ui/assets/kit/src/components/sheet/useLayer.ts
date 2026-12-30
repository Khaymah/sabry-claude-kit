import { useEffect, useRef, type RefObject } from 'react';
import { keepTabInside, openLayer, restoreFocus } from './layers';

export function useLayerEscape(open: boolean, onEscape: () => void, panel?: RefObject<HTMLElement | null>): void {
  const escape = useRef(onEscape);
  useEffect(() => {
    escape.current = onEscape;
  });
  useEffect(() => {
    if (!open) return;
    const layer = openLayer();
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel?.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (!layer.isTop()) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        escape.current();
      } else if (e.key === 'Tab' && panel?.current) {
        keepTabInside(e, panel.current);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      layer.release();
      restoreFocus(opener);
    };
  }, [open, panel]);
}
