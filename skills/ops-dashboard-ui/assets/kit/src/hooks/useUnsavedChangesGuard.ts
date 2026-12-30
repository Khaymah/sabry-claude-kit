import { useCallback, useEffect, useRef, useState } from 'react';
import { useHref, useLocation, useNavigate } from 'react-router-dom';
import { guardPop, rearmGuards } from '@/lib/popGuard';
import { routePath } from '@/lib/routePath';

type Exit = { by: 'close' } | { by: 'run'; run: () => void } | { by: 'link'; to: string } | { by: 'address'; to: string } | { by: 'history'; steps: number };

const entryIndex = () => (window.history.state as { idx?: number } | null)?.idx ?? null;

type Ask = (run: () => void) => void;

const asking: Ask[] = [];

export function leaveFirst(run: () => void) {
  const ask = asking.at(-1);
  if (ask) ask(run);
  else run();
}

export function useUnsavedChangesGuard(dirty: boolean, onBack: () => void, onDiscard?: () => void) {
  const navigate = useNavigate();
  const location = useLocation();
  const root = useHref('/');
  const [exit, setExit] = useState<Exit | null>(null);
  const leaving = useRef(false);
  const here = useRef<number | null>(null);
  const discard = useRef(onDiscard);
  useEffect(() => {
    discard.current = onDiscard;
  });

  useEffect(() => {
    if (!dirty) return;
    const ask: Ask = (run) => setExit({ by: 'run', run });
    asking.push(ask);
    return () => void asking.splice(asking.indexOf(ask), 1);
  }, [dirty]);

  useEffect(() => {
    here.current = entryIndex();
  }, [location]);

  useEffect(() => {
    leaving.current = false;
  }, [location, dirty]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (leaving.current) leaving.current = false;
      else e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    const onClick = (e: MouseEvent) => {
      if (leaving.current || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = (e.target as HTMLElement | null)?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      e.preventDefault();
      e.stopPropagation();
      const path = routePath(url.pathname, root);
      setExit(path === null ? { by: 'address', to: url.href } : { by: 'link', to: `${path}${url.search}${url.hash}` });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [dirty, root]);

  // IMPORTANT: the browser has already moved when this runs. SmoothRouter asks before it follows, so holding means stepping back to the entry the form is on; that step comes through here too and is held as well.
  useEffect(() => {
    if (!dirty) return;
    return guardPop({
      holds: () => {
        const at = entryIndex();
        if (leaving.current || at === null || here.current === null) return false;
        const steps = at - here.current;
        if (steps !== 0) {
          window.history.go(-steps);
          setExit((asked) => asked ?? { by: 'history', steps });
        }
        return true;
      },
      rearm: () => {
        leaving.current = false;
      },
    });
  }, [dirty]);

  const leave = useCallback(() => (dirty ? setExit({ by: 'close' }) : onBack()), [dirty, onBack]);

  const confirmLeave = useCallback(() => {
    if (!exit) return;
    leaving.current = true;
    setExit(null);
    if (exit.by === 'close') return onBack();
    discard.current?.();
    if (exit.by === 'run') {
      exit.run();
      leaving.current = false;
    } else if (exit.by === 'history') window.history.go(exit.steps);
    else if (exit.by === 'address') window.location.assign(exit.to);
    else navigate(exit.to);
  }, [exit, onBack, navigate]);

  const cancelLeave = useCallback(() => {
    setExit(null);
    rearmGuards();
  }, []);

  return { leaveRequested: exit !== null, leave, confirmLeave, cancelLeave };
}
