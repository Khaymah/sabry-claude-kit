import { useSyncExternalStore } from 'react';

let now = Date.now();
let timer = 0;
const listeners = new Set<() => void>();

function subscribe(fn: () => void) {
  listeners.add(fn);
  if (!timer) {
    now = Date.now();
    timer = window.setInterval(() => {
      now = Date.now();
      listeners.forEach((run) => run());
    }, 1000);
  }
  return () => {
    listeners.delete(fn);
    if (!listeners.size) {
      window.clearInterval(timer);
      timer = 0;
    }
  };
}

export function useNow(step = 1000): number {
  return useSyncExternalStore(subscribe, () => Math.floor(now / step) * step);
}

export function useToday(): number {
  return useSyncExternalStore(subscribe, () => new Date(now).setHours(12, 0, 0, 0));
}
