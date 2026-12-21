import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { keepTabInside, openLayer, restoreFocus as focusBack } from './layers';
import { Sheet } from './Sheet';
import {
  SheetStackApiContext,
  SheetStackContext,
  sheetPanelId,
  type ImperativeSheet,
  type SheetEntry,
  type SheetHandlers,
  type SheetStackApi,
  type SheetStackContextValue,
} from './sheet-context';

const MOTION_MS = 320;

interface ImperativeEntry extends ImperativeSheet {
  isOpen: boolean;
}

// IMPORTANT: one stack for the whole dashboard. A sheet opened from inside another sheet is pushed on top, the ones below stay mounted, offset and dimmed, and Escape, the back button and a click outside pop only the top layer.
export function SheetStackProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<ReadonlyArray<SheetEntry>>([]);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [imperative, setImperative] = useState<ReadonlyArray<ImperativeEntry>>([]);
  const handlers = useRef(new Map<string, SheetHandlers>());
  const openers = useRef(new Map<string, HTMLElement | null>());

  const live = entries.filter((entry) => entry.phase !== 'leave');
  const top = live[live.length - 1] ?? null;
  const topId = top?.id ?? null;
  const isOpen = entries.length > 0;
  const isEntering = entries.some((entry) => entry.phase === 'enter');
  const isShown = entries.some((entry) => entry.phase === 'in');
  const leavingKey = entries
    .filter((entry) => entry.phase === 'leave')
    .map((entry) => entry.id)
    .join(',');

  const register = useCallback((id: string, next: SheetHandlers) => {
    handlers.current.set(id, next);
  }, []);

  const open = useCallback((id: string) => {
    if (!openers.current.has(id)) openers.current.set(id, document.activeElement as HTMLElement | null);
    setEntries((current) => {
      const existing = current.find((entry) => entry.id === id);
      if (!existing) return [...current, { id, phase: 'enter' }];
      if (existing.phase === 'leave') return current.map((entry) => (entry.id === id ? { ...entry, phase: 'in' } : entry));
      return current;
    });
  }, []);

  const close = useCallback((id: string) => {
    setEntries((current) =>
      current.some((entry) => entry.id === id && entry.phase !== 'leave')
        ? current.map((entry) => (entry.id === id ? { ...entry, phase: 'leave' } : entry))
        : current,
    );
  }, []);

  const restoreFocus = useCallback((id: string) => {
    const opener = openers.current.get(id);
    openers.current.delete(id);
    handlers.current.delete(id);
    focusBack(opener);
  }, []);

  const remove = useCallback(
    (id: string) => {
      setEntries((current) => current.filter((entry) => entry.id !== id));
      restoreFocus(id);
    },
    [restoreFocus],
  );

  useEffect(() => {
    if (!isEntering) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() =>
        setEntries((current) => current.map((entry) => (entry.phase === 'enter' ? { ...entry, phase: 'in' } : entry))),
      );
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [isEntering]);

  useEffect(() => {
    if (!leavingKey) return;
    const gone = leavingKey.split(',');
    const timer = window.setTimeout(() => {
      setEntries((current) => current.filter((entry) => !gone.includes(entry.id) || entry.phase !== 'leave'));
      gone.forEach(restoreFocus);
    }, MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [leavingKey, restoreFocus]);

  const popTop = useCallback(() => {
    if (!topId) return;
    const current = handlers.current.get(topId);
    if (current && !current.dismissible) return;
    current?.onClose();
  }, [topId]);

  useEffect(() => {
    if (!isOpen) return;
    const layer = openLayer();
    const onKey = (event: KeyboardEvent) => {
      if (!layer.isTop()) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        popTop();
      }
      if (event.key === 'Tab' && topId) {
        const panel = document.getElementById(sheetPanelId(topId));
        if (panel) keepTabInside(event, panel);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      layer.release();
    };
  }, [isOpen, popTop, topId]);

  useEffect(() => {
    if (topId) document.getElementById(sheetPanelId(topId))?.focus({ preventScroll: true });
  }, [topId]);

  const show = useCallback((sheet: ImperativeSheet) => {
    setImperative((current) => {
      const index = current.findIndex((item) => item.key === sheet.key && item.isOpen);
      if (index >= 0) return current.map((item, i) => (i > index ? { ...item, isOpen: false } : item));
      return [...current, { ...sheet, isOpen: true }];
    });
  }, []);

  const back = useCallback(() => {
    setImperative((current) => {
      const lastOpen = [...current].reverse().find((item) => item.isOpen);
      return lastOpen ? current.map((item) => (item === lastOpen ? { ...item, isOpen: false } : item)) : current;
    });
  }, []);

  const closeAll = useCallback(() => {
    setImperative((current) => current.map((item) => ({ ...item, isOpen: false })));
  }, []);

  const hasClosedImperative = imperative.some((item) => !item.isOpen);
  useEffect(() => {
    if (!hasClosedImperative) return;
    const timer = window.setTimeout(() => setImperative((current) => current.filter((item) => item.isOpen)), MOTION_MS + 80);
    return () => window.clearTimeout(timer);
  }, [hasClosedImperative]);

  const contextValue = useMemo<SheetStackContextValue>(
    () => ({ entries, host, register, open, close, remove }),
    [entries, host, register, open, close, remove],
  );

  const api = useMemo<SheetStackApi>(
    () => ({ depth: live.length, show, back, closeAll }),
    [live.length, show, back, closeAll],
  );

  return (
    <SheetStackContext.Provider value={contextValue}>
      <SheetStackApiContext.Provider value={api}>
        {children}
        {imperative.map((item) => (
          <Sheet key={item.key} open={item.isOpen} onClose={back} title={item.title} description={item.description} footer={item.footer} size={item.size}>
            {item.content}
          </Sheet>
        ))}
        <div
          ref={setHost}
          className={cn('fixed inset-0 z-[300]', isOpen ? '' : 'pointer-events-none invisible')}
          data-sheet-host
        >
          <div
            aria-hidden
            onMouseDown={popTop}
            className={cn(
              'absolute inset-0 bg-scrim backdrop-blur-[2px] transition-opacity duration-300',
              isShown ? 'opacity-100' : 'opacity-0',
            )}
          />
        </div>
      </SheetStackApiContext.Provider>
    </SheetStackContext.Provider>
  );
}
