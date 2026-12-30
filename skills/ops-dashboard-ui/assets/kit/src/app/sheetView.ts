import { createElement, useState, type ComponentType } from 'react';
import { retryLazy } from '@/lib/retryLazy';
import type { OpenSheet } from './sheets';

type View = ComponentType<{ sheet: OpenSheet }>;

function whenIdle(fn: () => void) {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(fn, { timeout: 4000 });
  else setTimeout(fn, 1500);
}

export function sheetView(load: () => Promise<{ default: View }>): View {
  let ready: View | null = null;
  const fetch = async () => {
    const loaded = await load();
    ready = loaded.default;
    return loaded;
  };
  const later = retryLazy<{ sheet: OpenSheet }>(fetch);
  whenIdle(() => void fetch().catch(() => undefined));
  return function SheetView(props) {
    const [view] = useState<View>(() => ready ?? later);
    return createElement(view, props);
  };
}
