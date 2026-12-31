import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Router, UNSAFE_createBrowserHistory as createBrowserHistory } from 'react-router-dom';
import { crossFade } from '@/lib/motion';
import { patiently } from '@/lib/patiently';
import { popHeld } from '@/lib/popGuard';

interface SmoothRouterProps {
  children: ReactNode;
  basename?: string;
  prepare?: (pathname: string) => Promise<unknown> | null;
}

export function SmoothRouter({ children, basename, prepare }: SmoothRouterProps) {
  const [history] = useState(() => createBrowserHistory({ v5Compat: true }));
  const [state, setState] = useState({ action: history.action, location: history.location });
  const path = useRef(state.location.pathname);
  const turn = useRef(0);
  useLayoutEffect(
    () =>
      history.listen(({ action, location }) => {
        if (action === 'POP' && popHeld()) return;
        const mine = (turn.current += 1);
        const go = () => {
          if (mine !== turn.current) return;
          const moved = path.current !== location.pathname;
          path.current = location.pathname;
          if (moved) crossFade(() => setState({ action, location }));
          else setState({ action, location });
        };
        const wait = path.current === location.pathname ? null : prepare?.(location.pathname);
        if (wait) void patiently(wait).then(go);
        else go();
      }),
    [history, prepare],
  );
  return <Router basename={basename} location={state.location} navigationType={state.action} navigator={history}>{children}</Router>;
}
