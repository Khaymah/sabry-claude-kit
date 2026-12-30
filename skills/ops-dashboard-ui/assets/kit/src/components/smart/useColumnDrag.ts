import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { edgeStep } from '@/components/shared/dragSelect';
import { startPointerDrag } from '@/components/shared/pointerDrag';
import { COLUMN_MS, SWAP_EASE } from '@/lib/flip';
import { motionOff } from '@/lib/motion';
import { dropSpot } from './tableColumns';

const SLOP = 4;

export function useColumnDrag(root: RefObject<HTMLElement | null>, movable: string[], mark: () => void, onMove: (from: number, to: number) => void) {
  const [, setDrops] = useState(0);
  const stop = useRef<() => void>(undefined);
  const latest = useRef({ mark, onMove });
  useEffect(() => {
    latest.current = { mark, onMove };
  });
  useEffect(() => () => stop.current?.(), []);

  return (event: ReactPointerEvent<HTMLTableSectionElement>) => {
    stop.current?.();
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const head = (event.target as Element).closest<HTMLElement>('th[data-col]');
    const wrapper = root.current?.querySelector<HTMLElement>('[data-table-wrapper]');
    const from = movable.indexOf(head?.dataset.col ?? '');
    if (!head || !wrapper || from < 0) return;

    const startX = event.clientX;
    const startScroll = wrapper.scrollLeft;
    const rtl = getComputedStyle(wrapper).direction === 'rtl';
    const touched = new Set<HTMLElement>();
    let x = startX;
    let to = from;
    let dragging = false;
    let columns: HTMLElement[][] = [];
    let boxes: Array<{ left: number; width: number }> = [];

    const collect = () => {
      const heads = movable.map((id) => wrapper.querySelector<HTMLTableCellElement>(`thead th[data-col="${CSS.escape(id)}"]`)!);
      boxes = heads.map((th) => th.getBoundingClientRect());
      const rows = [...wrapper.querySelectorAll<HTMLTableRowElement>('tbody > tr:not(.group-row, .expand-row)')];
      columns = heads.map((th, i) => [
        th,
        ...rows.flatMap((row) => row.cells[th.cellIndex] ?? []),
        ...wrapper.querySelectorAll<HTMLElement>(`[data-under="${CSS.escape(movable[i]!)}"]`),
      ]);
    };
    const paint = () => {
      const held = boxes[from]!;
      const min = Math.min(...boxes.map((b) => b.left)) - held.left;
      const max = Math.max(...boxes.map((b) => b.left + b.width)) - held.left - held.width;
      const dx = Math.max(min, Math.min(max, x - startX + wrapper.scrollLeft - startScroll));
      const spot = dropSpot(boxes, from, dx, rtl);
      to = spot.to;
      columns.forEach((cells, i) => {
        for (const cell of cells) {
          touched.add(cell);
          cell.style.transition = i === from || motionOff() ? 'none' : `transform ${COLUMN_MS}ms ${SWAP_EASE}`;
          cell.style.transform = `translateX(${spot.shifts[i]}px)`;
          if (i !== from) continue;
          if (getComputedStyle(cell).position === 'static') cell.style.position = 'relative';
          cell.style.zIndex = cell.tagName === 'TH' ? '11' : cell.closest('tfoot') ? '9' : '3';
        }
      });
    };
    const clear = () => {
      for (const cell of touched) Object.assign(cell.style, { transition: '', transform: '', zIndex: '', position: '' });
    };
    const settle = (move: boolean) => {
      latest.current.mark();
      clear();
      if (move && to !== from) latest.current.onMove(from, to);
      setDrops((n) => n + 1);
    };

    stop.current = startPointerDrag({
      move: (move) => {
        x = move.clientX;
        if (!dragging) {
          if (Math.abs(x - startX) < SLOP) return false;
          dragging = true;
          collect();
        }
        paint();
        return true;
      },
      frame: () => {
        const box = wrapper.getBoundingClientRect();
        const step = edgeStep(x, box.left, box.right);
        const was = wrapper.scrollLeft;
        if (step) wrapper.scrollLeft += step;
        if (wrapper.scrollLeft !== was) paint();
      },
      drop: () => settle(true),
      abort: () => settle(false),
      interrupt: () => settle(false),
      clear,
    });
  };
}
