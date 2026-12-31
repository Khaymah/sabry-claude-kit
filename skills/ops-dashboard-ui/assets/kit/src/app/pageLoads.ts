import { PAGES } from './pages';

const { BASE_URL } = import.meta.env;
const BASE = BASE_URL.startsWith('/') ? BASE_URL.replace(/\/$/, '') : '';

export function preparePage(pathname: string): Promise<void> | null {
  const path = pathname.slice(BASE.length).replace(/\/+$/, '') || '/';
  const { Component } = PAGES.find((page) => page.path === path) ?? PAGES[0]!;
  return Component.ready() ? null : Component.load();
}

const whenIdle = (run: () => void) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(run, { timeout: 2000 }) : setTimeout(run, 200));

export function loadAhead() {
  const saving = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
  const left = saving ? [] : PAGES.filter((page) => !page.Component.ready());
  const next = () => {
    const page = left.shift();
    if (page) whenIdle(() => void page.Component.load().then(next, next));
  };
  next();
}
