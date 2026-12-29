import { useRef, useState, type PointerEvent } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useTranslation } from 'react-i18next';
import Columns3 from 'lucide-react/dist/esm/icons/columns-3.mjs';
import GripVertical from 'lucide-react/dist/esm/icons/grip-vertical.mjs';
import { FILTER_CONTROL } from '@/components/filters/styles';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useListSlide } from '@/lib/flip';
import { moved } from './tableSort';
import type { TableView } from './tableView';

const ROW = 40;

interface Drag {
  id: string;
  from: number;
  to: number;
  startY: number;
  dy: number;
}

export interface ColumnsMenuProps {
  columns: Array<{ id: string; label: string }>;
  view: TableView;
  change: (next: Partial<TableView>) => void;
  reset: () => void;
}

export type ColumnsListProps = Omit<ColumnsMenuProps, 'reset'>;

export function ColumnsList({ columns, view, change }: ColumnsListProps) {
  const { t } = useTranslation();
  const [drag, setDrag] = useState<Drag | null>(null);
  const list = useRef<HTMLUListElement | null>(null);
  const mark = useListSlide(list);
  const last = view.order.length - 1;
  const shift = (index: number): number => {
    if (!drag || index === drag.from) return 0;
    if (drag.from < index && index <= drag.to) return -ROW;
    if (drag.to <= index && index < drag.from) return ROW;
    return 0;
  };
  const start = (event: PointerEvent<HTMLElement>, id: string, from: number) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('input')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ id, from, to: from, startY: event.clientY, dy: 0 });
  };
  const track = (event: PointerEvent<HTMLElement>) => {
    if (!drag) return;
    const dy = Math.min((last - drag.from) * ROW, Math.max(-drag.from * ROW, event.clientY - drag.startY));
    setDrag({ ...drag, dy, to: drag.from + Math.round(dy / ROW) });
  };
  const drop = () => {
    if (!drag) return;
    mark();
    if (drag.to !== drag.from) change({ order: moved(view.order, drag.from, drag.to) });
    setDrag(null);
  };
  return (
    <ul ref={list} className={cn('m-0 flex list-none flex-col p-0', drag && 'select-none')}>
      {view.order.map((id, i) => {
        const column = columns.find((c) => c.id === id)!;
        const held = drag?.id === id;
        return (
          <li
            key={id}
            data-column={id}
            data-flip={id}
            onPointerMove={track}
            onPointerUp={drop}
            onPointerCancel={() => { mark(); setDrag(null); }}
            style={{ height: ROW, transform: `translateY(${held ? drag.dy : shift(i)}px)` }}
            className={cn('relative flex items-center gap-1 rounded-lg bg-popover pe-1.5', drag && !held && 'transition-transform duration-200', held ? 'z-10 bg-accent shadow-lg' : 'hover:bg-accent/60')}
          >
            <button
              type="button"
              data-no-tip
              aria-label={t('smart.move', { label: column.label })}
              className="flex h-full w-8 shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground hover:text-strong active:cursor-grabbing"
              onPointerDown={(event) => start(event, id, i)}
              onKeyDown={(event) => {
                const to = event.key === 'ArrowUp' ? i - 1 : event.key === 'ArrowDown' ? i + 1 : -1;
                if (to < 0 || to > last) return;
                event.preventDefault();
                mark();
                change({ order: moved(view.order, i, to) });
              }}
            >
              <GripVertical className="size-4" aria-hidden />
            </button>
            <label className="flex h-full flex-1 cursor-pointer items-center justify-between gap-2 text-sm">
              {column.label}
              <input type="checkbox" className="size-4" checked={!view.hidden.includes(id)} onChange={() => change({ hidden: view.hidden.includes(id) ? view.hidden.filter((x) => x !== id) : [...view.hidden, id] })} />
            </label>
          </li>
        );
      })}
    </ul>
  );
}

export function ColumnsMenu({ columns, view, change, reset }: ColumnsMenuProps) {
  const { t } = useTranslation();
  return (
    <Popover.Root>
      <Popover.Trigger type="button" className={cn(FILTER_CONTROL, 'inline-flex shrink-0 items-center gap-1.5 hover:bg-accent')}>
        <Columns3 className="size-3.5" aria-hidden />
        <span className="max-sm:sr-only">{t('smart.columns')}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-[200]" sideOffset={6} align="end" collisionPadding={8}>
          <Popover.Popup className="popup flex max-h-[min(82dvh,600px)] w-[270px] flex-col gap-1 overflow-y-auto rounded-xl border border-input bg-popover p-2 text-start shadow-xl outline-none">
            <span className="px-1.5 pb-0.5 text-xs text-muted-foreground">{t('smart.columnsHint')}</span>
            <ColumnsList columns={columns} view={view} change={change} />
            <Button variant="ghost" size="sm" className="h-9" onClick={reset}>{t('smart.restore')}</Button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
