import { useCallback } from 'react';
import { useHref, useLocation, useSearchParams } from 'react-router-dom';

const bare = (path: string) => path.replace(/\/+$/, '');

export function useUrlFilters() {
  const [params, setParams] = useSearchParams();
  const drawn = useHref(useLocation().pathname);
  const get = useCallback((key: string) => params.get(key) ?? '', [params]);
  const patch = useCallback(
    (changes: Record<string, string | null | undefined>) => {
      if (bare(window.location.pathname) !== bare(drawn)) return;
      setParams(
        () => {
          const next = new URLSearchParams(window.location.search);
          for (const [key, value] of Object.entries(changes)) {
            if (value) next.set(key, value);
            else next.delete(key);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setParams, drawn],
  );
  return { get, patch };
}
