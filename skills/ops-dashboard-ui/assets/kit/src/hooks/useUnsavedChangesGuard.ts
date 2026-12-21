import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

const BACK = '__back__';

export function useUnsavedChangesGuard(dirty: boolean, onBack: () => void) {
  const navigate = useNavigate();
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const leaving = useRef(false);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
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
      setPendingHref(`${url.pathname}${url.search}${url.hash}`);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [dirty]);

  const leave = useCallback(() => (dirty ? setPendingHref(BACK) : onBack()), [dirty, onBack]);

  const confirmLeave = useCallback(() => {
    const href = pendingHref;
    leaving.current = true;
    setPendingHref(null);
    if (href === BACK) onBack();
    else if (href) navigate(href);
  }, [pendingHref, onBack, navigate]);

  const cancelLeave = useCallback(() => setPendingHref(null), []);

  return { leaveRequested: pendingHref != null, leave, confirmLeave, cancelLeave };
}
