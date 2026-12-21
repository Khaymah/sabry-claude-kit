import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

export function useUrlTab<T extends string>(allowed: readonly T[], fallback: T, param = 'tab'): [T, (next: T) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get(param);
  const active = (allowed as readonly string[]).includes(raw ?? '') ? (raw as T) : fallback;

  const select = useCallback(
    (next: T) => {
      setParams(
        (current) => {
          const nextParams = new URLSearchParams(current);
          if (next === fallback) nextParams.delete(param);
          else nextParams.set(param, next);
          return nextParams;
        },
        { replace: true },
      );
    },
    [fallback, param, setParams],
  );

  return [active, select];
}
