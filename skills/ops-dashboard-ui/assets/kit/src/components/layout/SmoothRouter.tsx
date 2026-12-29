import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Router, UNSAFE_createBrowserHistory as createBrowserHistory } from 'react-router-dom';
import { crossFade } from '@/lib/motion';

export function SmoothRouter({ children }: { children: ReactNode }) {
  const [history] = useState(() => createBrowserHistory({ v5Compat: true }));
  const [state, setState] = useState({ action: history.action, location: history.location });
  const path = useRef(state.location.pathname);
  useLayoutEffect(
    () =>
      history.listen(({ action, location }) => {
        const moved = path.current !== location.pathname;
        path.current = location.pathname;
        if (moved) crossFade(() => setState({ action, location }));
        else setState({ action, location });
      }),
    [history],
  );
  return <Router location={state.location} navigationType={state.action} navigator={history}>{children}</Router>;
}
