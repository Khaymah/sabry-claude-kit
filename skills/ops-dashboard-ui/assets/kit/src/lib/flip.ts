import { useLayoutEffect, useRef, type RefObject } from 'react';
import { motionOff } from './motion';

export const SWAP_EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
export const LIST_MS = 240;
export const COLUMN_MS = 380;

const keyed = (root: Element | null) => [...(root?.querySelectorAll<HTMLElement>(':scope > [data-flip]') ?? [])];

export function useListSlide(list: RefObject<HTMLElement | null>): () => void {
  const before = useRef<Map<string, number> | null>(null);
  useLayoutEffect(() => {
    const from = before.current;
    before.current = null;
    if (!from || motionOff()) return;
    for (const el of keyed(list.current)) {
      el.getAnimations().forEach((a) => { if (!(a instanceof CSSTransition)) a.cancel(); });
      const was = from.get(el.dataset.flip!);
      const dy = was === undefined ? 0 : was - el.getBoundingClientRect().top;
      if (Math.abs(dy) > 0.5) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: LIST_MS, easing: SWAP_EASE });
    }
  });
  return () => {
    before.current = new Map(keyed(list.current).map((el) => [el.dataset.flip!, el.getBoundingClientRect().top]));
  };
}

interface Spot { edge: number; index: number }

const startEdge = (el: Element) => (document.documentElement.dir === 'ltr' ? el.getBoundingClientRect().left : el.getBoundingClientRect().right);

const heads = (root: Element | null) => [...(root?.querySelectorAll<HTMLElement>('thead th[data-col]') ?? [])];
const pinned = (th: Element) => th.classList.contains('pin-start') || th.classList.contains('pin-end');

export function useColumnSlide(root: RefObject<HTMLElement | null>): () => void {
  const before = useRef<Map<string, Spot> | null>(null);
  const running = useRef<Animation[]>([]);
  useLayoutEffect(() => {
    const from = before.current;
    before.current = null;
    if (!from || motionOff()) return;
    running.current.forEach((a) => a.cancel());
    running.current = [];
    const wrapper = root.current?.querySelector<HTMLElement>('[data-table-wrapper]');
    if (!wrapper) return;
    wrapper.style.overflowX = '';
    const view = wrapper.getBoundingClientRect();
    const rows = [...wrapper.querySelectorAll<HTMLTableRowElement>('tbody > tr:not(.group-row, .expand-row)')].filter((tr) => {
      const r = tr.getBoundingClientRect();
      return r.bottom > view.top && r.top < view.bottom;
    });
    const fits = wrapper.scrollWidth <= wrapper.clientWidth;
    const now = heads(wrapper);
    const moves = now.map((th, index) => ({ th, index, was: from.get(th.dataset.col!) })).filter(({ th }) => !pinned(th));
    const far = Math.max(...moves.map((m) => Math.abs(m.index - (m.was?.index ?? m.index))), 0);
    for (const { th, index, was } of moves) {
      const dx = was ? was.edge - startEdge(th) : 0;
      if (was && Math.abs(dx) < 0.5) continue;
      const lead = was && far > 0 && Math.abs(index - was.index) === far;
      const under = wrapper.querySelectorAll<HTMLElement>(`[data-under="${CSS.escape(th.dataset.col!)}"]`);
      const cells = [th, ...rows.map((tr) => tr.cells[index]).filter(Boolean), ...under] as HTMLElement[];
      for (const cell of cells) {
        const layer = cell === th ? (lead ? 11 : 10) : lead ? 3 : 2;
        const frames = was
          ? [{ transform: `translateX(${dx}px)`, zIndex: layer }, { transform: 'none', zIndex: layer }]
          : [{ opacity: 0 }, { opacity: 1 }];
        running.current.push(cell.animate(frames, { duration: COLUMN_MS, easing: SWAP_EASE }));
      }
    }
    if (!fits || !running.current.length) return;
    const mine = running.current;
    wrapper.style.overflowX = 'hidden';
    void Promise.allSettled(mine.map((a) => a.finished)).then(() => {
      if (running.current === mine) wrapper.style.overflowX = '';
    });
  });
  return () => {
    before.current ??= new Map(heads(root.current).map((th, index) => [th.dataset.col!, { edge: startEdge(th), index }]));
  };
}
