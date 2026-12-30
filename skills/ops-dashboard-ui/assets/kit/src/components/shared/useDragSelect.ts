import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import type { DataTableSelection } from './DataTable';
import { dragSelected, edgeStep } from './dragSelect';

const CONTROLS = 'a,button,input,select,textarea,label,summary,[role="button"],[role="checkbox"],[role="switch"],[role="combobox"],[contenteditable],[data-prevent-row-click]';
const ROWS = ':scope > tr[data-row]';

function scrollerOf(node: HTMLElement): Element {
  for (let el: HTMLElement | null = node; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return document.documentElement;
}

function swallowNextClick() {
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener('click', swallow, { capture: true, once: true });
  window.setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
}

export function useDragSelect<T>(selection: DataTableSelection<T> | undefined) {
  const latest = useRef(selection);
  const stop = useRef<() => void>(undefined);
  useEffect(() => {
    latest.current = selection;
  });
  useEffect(() => () => stop.current?.(), []);

  return (event: ReactPointerEvent<HTMLTableSectionElement>) => {
    stop.current?.();
    if (!latest.current || event.pointerType !== 'mouse' || event.button !== 0) return;
    const body = event.currentTarget;
    const target = event.target as Element;
    const row = target.closest<HTMLElement>('tr[data-row]');
    if (!row || row.parentElement !== body) return;
    const control = target.closest(CONTROLS);
    if (control && control !== row && row.contains(control)) return;

    const from = row.dataset.row!;
    const before = new Set(latest.current.selected);
    const listeners = new AbortController();
    let y = event.clientY;
    let to = from;
    let frame = 0;
    let dragging = false;
    let cancelled = false;

    const area = () => {
      const scroller = scrollerOf(body.closest<HTMLElement>('[data-table-wrapper]') ?? body);
      const box = scroller.getBoundingClientRect();
      const head = body.parentElement!.querySelector('thead')?.getBoundingClientRect().bottom ?? 0;
      return { scroller, top: Math.max(box.top, head, 0), bottom: Math.min(box.bottom, window.innerHeight) };
    };
    const follow = () => {
      const rows = [...body.querySelectorAll<HTMLElement>(ROWS)];
      if (!rows.length) return;
      const { top, bottom } = area();
      const at = Math.max(top + 1, Math.min(y, bottom - 1));
      const under = at < rows[0]!.getBoundingClientRect().top
        ? rows[0]
        : at >= rows.at(-1)!.getBoundingClientRect().bottom
          ? rows.at(-1)
          : rows.find((item) => {
              const box = item.getBoundingClientRect();
              return at >= box.top && at < box.bottom;
            });
      const next = under?.dataset.row;
      if (next === undefined || next === to) return;
      if (!dragging) {
        dragging = true;
        document.body.classList.add('select-none');
        frame = requestAnimationFrame(scroll);
      }
      to = next;
      window.getSelection()?.removeAllRanges();
      const list = rows.map((item) => ({ key: item.dataset.row!, pick: item.dataset.pick !== undefined }));
      latest.current?.onChange(dragSelected(list, before, from, to));
    };
    const scroll = () => {
      const { scroller, top, bottom } = area();
      const step = edgeStep(y, top, bottom);
      if (step) {
        scroller.scrollTop += step;
        follow();
      }
      frame = requestAnimationFrame(scroll);
    };
    const halt = () => {
      cancelAnimationFrame(frame);
      document.body.classList.remove('select-none');
    };
    const end = () => {
      halt();
      listeners.abort();
    };
    stop.current = end;

    const options = { signal: listeners.signal, capture: true };
    window.addEventListener('pointermove', (move) => {
      if (!(move.buttons & 1)) return end();
      if (cancelled) return;
      y = move.clientY;
      follow();
      if (dragging) window.getSelection()?.removeAllRanges();
    }, options);
    window.addEventListener('pointerup', () => {
      if (dragging || window.getSelection()?.toString()) swallowNextClick();
      end();
    }, options);
    window.addEventListener('pointercancel', end, options);
    window.addEventListener('blur', end, { signal: listeners.signal });
    window.addEventListener('dragstart', (drag) => drag.preventDefault(), options);
    window.addEventListener('keydown', (key) => {
      if (key.key !== 'Escape' || !dragging || cancelled) return;
      key.preventDefault();
      key.stopPropagation();
      cancelled = true;
      halt();
      latest.current?.onChange(before);
    }, options);
  };
}
