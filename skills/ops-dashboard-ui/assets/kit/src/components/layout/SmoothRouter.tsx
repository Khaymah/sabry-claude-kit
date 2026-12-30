import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Router, UNSAFE_createBrowserHistory as createBrowserHistory } from 'react-router-dom';
import { crossFade } from '@/lib/motion';
import { popHeld } from '@/lib/popGuard';

export function SmoothRouter({ children, basename }: { children: ReactNode; basename?: string }) {
  const [history] = useState(() => createBrowserHistory({ v5Compat: true }));
  const [state, setState] = useState({ action: history.action, location: history.location });
  const path = useRef(state.location.pathname);
  useLayoutEffect(
    () =>
      history.listen(({ action, location }) => {
        if (action === 'POP' && popHeld()) return;
        const moved = path.current !== location.pathname;
        path.current = location.pathname;
        if (moved) crossFade(() => setState({ action, location }));
        else setState({ action, location });
      }),
    [history],
  );
  return <Router basename={basename} location={state.location} navigationType={state.action} navigator={history}>{children}</Router>;
}
