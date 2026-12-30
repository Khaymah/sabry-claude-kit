import { useEffect, useRef, type FocusEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { edgeStep } from '@/components/shared/dragSelect';
import { startPointerDrag } from '@/components/shared/pointerDrag';
import { rowsOf, rowUnder, scrollArea } from '@/components/shared/useDragSelect';
import { formatNumber } from '@/lib/formatDate';
import { fillKeys, planFill, type Written } from './editModel';
import { TIP_CLASS } from '@/components/shared/tipClass';

const SLOP = 4;

export interface FillAsked {
  region: RefObject<HTMLElement | null>;
  visible: () => Array<{ key: string; group: string }>;
  valueOf: (row: string, column: string) => string;
  can: (row: string, column: string) => boolean;
  write: (cells: Written[], skipped: number, undoable: boolean, same?: boolean) => void;
  announce: (text: string) => void;
}

interface Mark {
  column: string;
  from: string;
  to: string;
  value: string;
}

export function useFill({ region, visible, valueOf, can, write, announce }: FillAsked) {
  const { t } = useTranslation();
  const mark = useRef<Mark | null>(null);
  const stop = useRef<() => void>(undefined);
  const latest = useRef({ visible, valueOf, can, write });
  useEffect(() => {
    latest.current = { visible, valueOf, can, write };
  });
  useEffect(() => () => stop.current?.(), []);

  const keys = () => (mark.current ? fillKeys(latest.current.visible(), mark.current.from, mark.current.to) : []);
  const paint = () => {
    region.current?.querySelectorAll('[data-marked]').forEach((el) => el.removeAttribute('data-marked'));
    const others = keys().filter((key) => latest.current.can(key, mark.current!.column));
    if (!others.length) return;
    for (const key of [mark.current!.from, ...others]) region.current?.querySelector(`tr[data-row="${CSS.escape(key)}"] > td[data-col="${CSS.escape(mark.current!.column)}"]`)?.setAttribute('data-marked', '');
  };
  useEffect(paint);
  const clear = () => {
    mark.current = null;
    dropChip();
    paint();
  };
  const plan = (held: Mark) => planFill({ keys: keys(), column: held.column, value: held.value, current: (row) => latest.current.valueOf(row, held.column), can: (row) => latest.current.can(row, held.column) });
  const chip = useRef<HTMLDivElement | null>(null);
  const dropChip = () => {
    chip.current?.remove();
    chip.current = null;
  };
  const showChip = (x: number, y: number) => {
    if (!mark.current || !keys().length) return dropChip();
    const n = plan(mark.current).cells.length;
    const el = (chip.current ??= document.body.appendChild(document.createElement('div')));
    el.dataset.fillCount = '';
    el.setAttribute('aria-hidden', 'true');
    el.className = TIP_CLASS;
    el.textContent = t('smart.willChange', { count: n, formatted: formatNumber(n) });
    const half = el.offsetWidth / 2;
    Object.assign(el.style, { left: `${Math.max(half + 8, Math.min(x, window.innerWidth - half - 8))}px`, top: `${y - 12}px`, transform: 'translate(-50%, -100%)' });
  };
  useEffect(() => () => chip.current?.remove(), []);
  const commit = () => {
    const held = mark.current;
    const others = keys();
    const planned = held && others.length ? plan(held) : null;
    clear();
    if (planned) latest.current.write(planned.cells, planned.skipped, true, !planned.cells.length && planned.skipped < others.length);
  };
  const count = () => {
    const n = keys().filter((key) => latest.current.can(key, mark.current!.column)).length;
    if (n) announce(t('smart.marked', { count: n + 1, formatted: formatNumber(n + 1) }));
  };
  const placeOf = (target: EventTarget, selector: string) => {
    const found = (target as Element).closest(selector);
    const column = found?.closest<HTMLElement>('td[data-col]')?.dataset.col;
    const tr = found?.closest<HTMLElement>('tr[data-row]');
    return column && tr ? { column, from: tr.dataset.row!, body: tr.parentElement! } : null;
  };

  const onPointerDown = (event: ReactPointerEvent) => {
    stop.current?.();
    if (mark.current) clear();
    if (event.button !== 0) return;
    const place = placeOf(event.target, '[data-fill-handle]');
    if (!place) return;
    event.preventDefault();
    const { column, from, body } = place;
    const startY = event.clientY;
    const value = latest.current.valueOf(from, column);
    let x = event.clientX;
    let y = startY;
    let dragging = false;
    const follow = () => {
      const rows = rowsOf(body);
      if (!rows.length) return;
      const { top, bottom } = scrollArea(body);
      const to = rowUnder(rows, Math.max(top + 1, Math.min(y, bottom - 1)))?.dataset.row;
      if (to === undefined || to === mark.current?.to) return;
      mark.current = { column, from, to, value };
      paint();
    };
    stop.current = startPointerDrag({
      move: (move) => {
        x = move.clientX;
        y = move.clientY;
        dragging ||= Math.abs(y - startY) >= SLOP;
        if (dragging) {
          follow();
          showChip(x, y);
        }
        return dragging;
      },
      frame: () => {
        const { scroller, top, bottom } = scrollArea(body);
        const step = edgeStep(y, top, bottom);
        if (!step) return;
        scroller.scrollTop += step;
        follow();
        showChip(x, y);
      },
      drop: commit,
      abort: clear,
      interrupt: clear,
    });
  };

  const onKeyDownCapture = (event: KeyboardEvent) => {
    const place = placeOf(event.target, '[data-fill-cell]');
    if (!place) return;
    const taken = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      taken();
      const list = latest.current.visible();
      const at = list.findIndex((x) => x.key === (mark.current?.to ?? place.from));
      const next = list[at + (event.key === 'ArrowUp' ? -1 : 1)];
      if (!next || next.group !== list.find((x) => x.key === place.from)?.group) return;
      mark.current = { column: place.column, from: place.from, to: next.key, value: mark.current?.value ?? latest.current.valueOf(place.from, place.column) };
      paint();
      count();
      return;
    }
    if (!mark.current) return;
    if ((event.ctrlKey || event.metaKey) && event.code === 'KeyD') {
      taken();
      commit();
    } else if (event.key === 'Escape') {
      taken();
      clear();
      announce(t('smart.fillCancelled'));
    }
  };

  const onBlurCapture = (event: FocusEvent) => {
    if (mark.current && placeOf(event.target, '[data-fill-cell]') && event.relatedTarget !== event.target) clear();
  };

  return { onPointerDown, onKeyDownCapture, onBlurCapture };
}
