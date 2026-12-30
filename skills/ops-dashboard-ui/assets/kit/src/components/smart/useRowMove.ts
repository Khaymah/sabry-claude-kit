import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { inTime, loadAgain } from '@/app/connection';
import { edgeStep } from '@/components/shared/dragSelect';
import { startPointerDrag } from '@/components/shared/pointerDrag';
import { rowsOf, scrollArea } from '@/components/shared/useDragSelect';
import { LIST_MS, SWAP_EASE } from '@/lib/flip';
import { formatNumber } from '@/lib/formatDate';
import { motionOff } from '@/lib/motion';
import { canReturn, dropStale, moveKey, moveOf, placeBy, splitAnswer, type EditResult, type RowMove } from './editModel';
import { dropSpot } from './tableColumns';
import type { useUndoToasts } from './useUndoToasts';

const SLOP = 4;

export interface RowMoveAsked {
  region: RefObject<HTMLElement | null>;
  onMove?: (move: RowMove) => Promise<EditResult>;
  keys: string[];
  offset: number;
  total: number;
  blocked: boolean;
  nameOf: (row: string) => string;
  onOrder: (order: string[] | null) => void;
  follow: (index: number) => void;
  announce: (text: string) => void;
  present: ReadonlySet<string>;
  remote: boolean;
  release: () => void;
  onReload?: () => unknown;
  toasts: ReturnType<typeof useUndoToasts>;
}

const cellsOf = (row: HTMLElement) => {
  const next = row.nextElementSibling as HTMLElement | null;
  return [...row.children, ...(next?.classList.contains('expand-row') ? next.children : [])] as HTMLElement[];
};

export function useRowMove({ region, onMove, keys, offset, total, blocked, nameOf, onOrder, follow, announce, present, remote, release, onReload, toasts }: RowMoveAsked) {
  const { t } = useTranslation();
  const [, setSettled] = useState(0);
  const stop = useRef<() => void>(undefined);
  const sent = useRef(0);
  const tops = useRef<Map<string, number> | null>(null);
  const focus = useRef<string | null>(null);
  const latest = useRef({ onMove, keys, offset, total, blocked, nameOf, onOrder, follow, present, remote, release, onReload, toasts });
  useEffect(() => {
    latest.current = { onMove, keys, offset, total, blocked, nameOf, onOrder, follow, present, remote, release, onReload, toasts };
  });
  useEffect(() => () => stop.current?.(), []);

  const rows = () => [...(region.current?.querySelectorAll<HTMLElement>('tbody > tr[data-row]') ?? [])];
  const remember = () => {
    tops.current = new Map(rows().map((row) => [row.dataset.row!, row.firstElementChild!.getBoundingClientRect().top]));
  };
  useLayoutEffect(() => {
    const from = tops.current;
    tops.current = null;
    if (from && !motionOff()) {
      for (const row of rows()) {
        const was = from.get(row.dataset.row!);
        const dy = was === undefined ? 0 : was - row.firstElementChild!.getBoundingClientRect().top;
        if (Math.abs(dy) > 0.5) for (const cell of cellsOf(row)) cell.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: LIST_MS, easing: SWAP_EASE });
      }
    }
    if (focus.current === null) return;
    const handle = region.current?.querySelector<HTMLElement>(`tr[data-row="${CSS.escape(focus.current)}"] [data-move-handle]`);
    if (!handle) return;
    focus.current = null;
    handle.focus();
  });

  const send = (move: RowMove, next: string[] | null, back: RowMove | null) => {
    const { onMove: save, nameOf: named } = latest.current;
    if (!save) return;
    const { id } = move;
    const name = named(id);
    const failed = t(back ? 'smart.moveFailed' : 'smart.undoMoveFailed', { name });
    sent.current += 1;
    const seq = sent.current;
    remember();
    latest.current.release();
    if (next) {
      latest.current = { ...latest.current, keys: next };
      latest.current.onOrder(next);
      const at = next.indexOf(id);
      latest.current.follow(at);
      announce(t('smart.position', { at: formatNumber(latest.current.offset + at + 1), total: formatNumber(latest.current.total) }));
    }
    const done = back ? t('smart.movedRow', { name }) : t('smart.undone');
    const undo = back ? () => putBack(back) : undefined;
    if (back) latest.current.toasts.show({ name: 'move', text: done, undo, waiting: true });
    else latest.current.toasts.close('move');
    void inTime(() => save(move))
      .catch(() => null)
      .then(async (answer) => {
        const { ok, failed: refused, unknown } = splitAnswer([id], answer);
        const loaded = unknown.length > 0 && (await loadAgain(latest.current.onReload));
        const last = sent.current === seq;
        const message = back && last ? 'move' : `${back ? 'move' : 'undone'}-${seq}`;
        if (refused.length) latest.current.toasts.show({ name: message, text: failed, tone: 'error' });
        else if (unknown.length) latest.current.toasts.show({ name: message, text: t(loaded ? 'smart.unconfirmed' : 'smart.unconfirmedReload'), tone: 'warning' });
        else if (last) latest.current.toasts.show({ name: message, text: done, undo });
        if (!last) return;
        remember();
        if (!ok.length) latest.current.release();
        latest.current.onOrder(null);
        setSettled((n) => n + 1);
      });
  };

  function putBack(move: RowMove) {
    const { present: there, remote: paged, keys: now, blocked: held, nameOf: named } = latest.current;
    if (!paged && !canReturn(move, there)) {
      latest.current.toasts.show({ name: 'move', text: t('smart.undoMoveFailed', { name: named(move.id) }), tone: 'error' });
      return;
    }
    send(move, !held && now.includes(move.id) ? placeBy(now, move) : null, null);
  }

  const apply = (id: string, next: string[]) => {
    const now = latest.current.keys;
    if (next.some((key, i) => key !== now[i])) send(moveOf(next, id), next, moveOf(now, id));
  };

  const step = (id: string, by: -1 | 1, refocus = true) => {
    const now = latest.current.keys;
    const to = now.indexOf(id) + by;
    if (to < 0 || to >= now.length) return;
    if (refocus) focus.current = id;
    apply(id, moveKey(now, id, to));
  };

  const onPointerDown = (event: ReactPointerEvent) => {
    stop.current?.();
    if (event.button !== 0 || latest.current.blocked) return;
    const tr = (event.target as Element).closest('[data-move-handle]')?.closest<HTMLElement>('tr[data-row]');
    if (!tr) return;
    event.preventDefault();
    const body = tr.parentElement!;
    const id = tr.dataset.row!;
    const startKeys = latest.current.keys;
    const list = rowsOf(body);
    const from = list.indexOf(tr);
    const startY = event.clientY;
    const startScroll = scrollArea(body).scroller.scrollTop;
    const boxes = list.map((row) => {
      const { top, height } = row.getBoundingClientRect();
      const open = row.nextElementSibling?.classList.contains('expand-row') ? row.nextElementSibling.getBoundingClientRect().height : 0;
      return { left: top, width: height + open };
    });
    let y = startY;
    let to = from;
    let dragging = false;
    const paint = () => {
      const held = boxes[from]!;
      const min = boxes[0]!.left - held.left;
      const max = boxes.at(-1)!.left + boxes.at(-1)!.width - held.left - held.width;
      const dy = Math.max(min, Math.min(max, y - startY + scrollArea(body).scroller.scrollTop - startScroll));
      const spot = dropSpot(boxes, from, dy, false);
      to = spot.to;
      list.forEach((row, i) => {
        for (const cell of cellsOf(row)) {
          cell.style.transition = i === from || motionOff() ? 'none' : `transform ${LIST_MS}ms ${SWAP_EASE}`;
          cell.style.transform = `translateY(${spot.shifts[i]}px)`;
          if (i !== from) continue;
          if (getComputedStyle(cell).position === 'static') cell.style.position = 'relative';
          cell.style.zIndex = '6';
          cell.setAttribute('data-lifted', '');
        }
      });
    };
    const clear = () => {
      for (const row of list) {
        for (const cell of cellsOf(row)) {
          Object.assign(cell.style, { transition: '', transform: '', zIndex: '', position: '' });
          cell.removeAttribute('data-lifted');
        }
      }
    };
    const back = () => {
      remember();
      clear();
      setSettled((n) => n + 1);
    };
    stop.current = startPointerDrag({
      move: (move) => {
        y = move.clientY;
        dragging ||= Math.abs(y - startY) >= SLOP;
        if (dragging) paint();
        return dragging;
      },
      frame: () => {
        const { scroller, top, bottom } = scrollArea(body);
        const by = edgeStep(y, top, bottom);
        const was = scroller.scrollTop;
        if (by) scroller.scrollTop += by;
        if (scroller.scrollTop !== was) paint();
      },
      drop: () => {
        if (to === from) return back();
        const { keys: now, blocked: held } = latest.current;
        if (dropStale(startKeys, now, held)) {
          back();
          const why = t('smart.moveDropped');
          latest.current.toasts.show({ name: 'move', text: why, tone: 'warning' });
          announce(why);
          return;
        }
        const target = now.indexOf(list[to]!.dataset.row!);
        remember();
        clear();
        apply(id, moveKey(now, id, target));
      },
      abort: back,
      interrupt: back,
      clear,
    });
  };

  return { step, onPointerDown };
}
