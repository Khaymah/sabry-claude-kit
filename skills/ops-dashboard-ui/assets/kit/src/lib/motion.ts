import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';

export const motionOff = () => document.documentElement.dataset.dMotion === 'off' || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const canCrossFade = typeof document !== 'undefined' && 'startViewTransition' in document;

export function crossFade(update: () => void) {
  if (!canCrossFade || motionOff() || document.visibilityState !== 'visible') {
    update();
    return;
  }
  const transition = document.startViewTransition(() => flushSync(update));
  transition.ready.catch(() => undefined);
  transition.finished.catch(() => undefined);
}

export function useCountUp(target: number, duration = 700): number {
  const [value, setValue] = useState(() => (motionOff() ? target : 0));
  useEffect(() => {
    let frame = 0;
    let start = 0;
    let from = 0;
    const still = motionOff();
    const step = (at: number) => {
      if (!start) start = at;
      const t = still ? 1 : Math.min(1, (at - start) / duration);
      setValue((current) => {
        if (at === start) from = current;
        return t === 1 ? target : from + (target - from) * (1 - (1 - t) ** 3);
      });
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, duration]);
  return value;
}
