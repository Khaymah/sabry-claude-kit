import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';

export const motionOff = () => document.documentElement.dataset.dMotion === 'off' || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const canCrossFade = typeof document !== 'undefined' && 'startViewTransition' in document;

function keepMenuPress(ready: Promise<unknown>) {
  let press: MouseEvent | null = null;
  const hold = (event: MouseEvent) => {
    if (event.target === document.documentElement && !event.ctrlKey && !event.metaKey && !event.shiftKey) press = event;
  };
  const give = () => {
    document.removeEventListener('click', hold, true);
    if (press) document.elementFromPoint(press.clientX, press.clientY)?.closest<HTMLElement>('aside nav a')?.click();
  };
  document.addEventListener('click', hold, true);
  ready.then(give, give);
}

export function crossFade(update: () => void) {
  if (!canCrossFade || motionOff() || document.visibilityState !== 'visible') {
    update();
    return;
  }
  const transition = document.startViewTransition(() => flushSync(update));
  keepMenuPress(transition.ready);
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
