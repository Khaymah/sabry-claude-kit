import { flushSync } from 'react-dom';
import { motionOff } from './motion';

export interface RevealOrigin {
  clientX: number;
  clientY: number;
  detail: number;
  currentTarget: Element | null;
}

export const REVEAL_MS = 1000;

export function originOf(event: { nativeEvent: Event; currentTarget: Element }): RevealOrigin {
  const at = event.nativeEvent as Partial<MouseEvent>;
  return { clientX: at.clientX ?? 0, clientY: at.clientY ?? 0, detail: at.detail ?? 0, currentTarget: event.currentTarget };
}

export function revealTheme(apply: () => void, origin?: RevealOrigin) {
  const html = document.documentElement;
  const rect = origin?.currentTarget?.getBoundingClientRect();
  const point = origin && origin.detail > 0
    ? { x: origin.clientX, y: origin.clientY }
    : rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
  if (!point || motionOff() || typeof document.startViewTransition !== 'function') {
    apply();
    return;
  }
  const { x, y } = point;
  const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  html.classList.add('theme-reveal');
  const transition = document.startViewTransition(() => flushSync(apply));
  const cleanup = () => html.classList.remove('theme-reveal');
  transition.finished.then(cleanup, cleanup);
  transition.ready.then(() => {
    html.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: REVEAL_MS, easing: 'ease-in-out', pseudoElement: '::view-transition-new(root)' },
    );
  }).catch(() => undefined);
}
