import { useCallback, useEffect, useRef } from 'react';
import { useInRouterContext, useSearchParams } from 'react-router-dom';
import { liveSearch, writeSearch } from './rules';

export interface Address {
  value: string;
  write: (value: string) => void;
}

export function useAddress(name: string): Address {
  const routed = useInRouterContext();
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const router = routed ? useSearchParams() : null;
  const set = useRef(router?.[1]);
  useEffect(() => {
    set.current = router?.[1];
  });
  const write = useCallback((value: string) => {
    set.current?.(() => {
      // shortcut: reads the window's address so a change made in the same tick is kept; a memory router needs its own copy of this file
      const { hash, search } = window.location;
      return writeSearch(liveSearch(hash, search), name, value);
    }, { replace: true });
  }, [name]);
  return { value: router?.[0].get(name) ?? '', write };
}
