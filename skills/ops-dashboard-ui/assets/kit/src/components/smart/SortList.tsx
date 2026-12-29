import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import GripVertical from 'lucide-react/dist/esm/icons/grip-vertical.mjs';
import { cn } from '@/lib/utils';
import { useListSlide } from '@/lib/flip';
import { moved } from './tableSort';

export interface SortListProps<T> {
  items: T[];
  keyOf: (item: T) => string;
  labelOf: (item: T) => string;
  onOrder: (items: T[]) => void;
  children: (item: T, index: number) => ReactNode;
  disabled?: boolean;
  itemClassName?: string;
}

export function SortList<T>({ items, keyOf, labelOf, onOrder, children, disabled, itemClassName }: SortListProps<T>) {
  const { t } = useTranslation();
  const list = useRef<HTMLUListElement | null>(null);
  const mark = useListSlide(list);
  const [held, setHeld] = useState<string | null>(null);
  const live = useRef({ items, keyOf, onOrder, mark });
  useEffect(() => {
    live.current = { items, keyOf, onOrder, mark };
  });
  useEffect(() => {
    if (!held) return;
    const track = (event: PointerEvent) => {
      const { items: now, keyOf: key, onOrder: order, mark: keep } = live.current;
      const from = now.findIndex((x) => key(x) === held);
      const edge = list.current?.getBoundingClientRect().top ?? 0;
      const rows = ([...(list.current?.children ?? [])] as HTMLElement[]).map((el) => {
        const top = edge + el.offsetTop - list.current!.offsetTop;
        return { top, height: el.offsetHeight, bottom: top + el.offsetHeight };
      });
      const height = rows[from]?.height ?? 0;
      const to = rows.findIndex((r, i) => (i < from ? event.clientY < r.top + Math.min(height, r.height) : i > from && event.clientY > r.bottom - Math.min(height, r.height) && event.clientY <= r.bottom + 8));
      if (from < 0 || to < 0) return;
      keep();
      order(moved(now, from, to));
    };
    const drop = () => setHeld(null);
    window.addEventListener('pointermove', track);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', drop);
    return () => {
      window.removeEventListener('pointermove', track);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', drop);
    };
  }, [held]);
  return (
    <ul ref={list} className={cn('m-0 flex list-none flex-col gap-1.5 p-0', held && 'select-none')}>
      {items.map((item, i) => {
        const key = keyOf(item);
        return (
          <li key={key} data-flip={key} className={cn('flex items-stretch gap-1 transition-[background-color,box-shadow]', itemClassName, held === key && 'relative z-10 rounded-lg bg-accent shadow-lg')}>
            {disabled ? null : (
              <button
                type="button"
                data-no-tip
                aria-label={t('smart.move', { label: labelOf(item) })}
                className="flex w-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-lg text-muted-foreground hover:text-strong active:cursor-grabbing"
                onPointerDown={(event) => { if (event.button === 0) setHeld(key); }}
                onKeyDown={(event) => {
                  const to = event.key === 'ArrowUp' ? i - 1 : event.key === 'ArrowDown' ? i + 1 : -1;
                  if (to < 0 || to >= items.length) return;
                  event.preventDefault();
                  mark();
                  onOrder(moved(items, i, to));
                }}
              >
                <GripVertical className="size-4" aria-hidden />
              </button>
            )}
            <div className="min-w-0 flex-1">{children(item, i)}</div>
          </li>
        );
      })}
    </ul>
  );
}
