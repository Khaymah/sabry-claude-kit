import { useRef, useState, type PointerEvent } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useTranslation } from 'react-i18next';
import Columns3 from 'lucide-react/dist/esm/icons/columns-3.mjs';
import GripVertical from 'lucide-react/dist/esm/icons/grip-vertical.mjs';
import Pin from 'lucide-react/dist/esm/icons/pin.mjs';
import { SearchFilter } from '@/components/filters';
import { FILTER_CONTROL } from '@/components/filters/styles';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useListSlide } from '@/lib/flip';
import { togglePin } from './tableColumns';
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

export interface ColumnsListProps {
  columns: Array<{ id: string; label: string }>;
  view: TableView;
  change: (next: Partial<TableView>) => void;
  pinnable?: boolean;
}

export interface ViewOptionsProps {
  hasTotals?: boolean;
  folding?: { shut: boolean; server: boolean; toggle: () => void };
  view: TableView;
  change: (next: Partial<TableView>) => void;
}

export interface ColumnsMenuProps extends Omit<ColumnsListProps, 'pinnable'>, ViewOptionsProps {
  groups?: Array<{ id: string; label: string }>;
  onGroup: (group: string) => void;
  reset: () => void;
}

export function ViewOptions({ hasTotals, folding, view, change }: ViewOptionsProps) {
  const { t } = useTranslation();
  return (
    <>
      {folding ? <Button variant="outline" size="sm" className="h-9" onClick={folding.toggle}>{t(folding.server ? (folding.shut ? 'smart.openGroups' : 'smart.foldGroups') : folding.shut ? 'smart.openAll' : 'smart.foldAll')}</Button> : null}
      {hasTotals ? (
        <label className="flex min-h-9 cursor-pointer items-center justify-between gap-2 px-1.5 text-sm">
          {t('smart.showTotals')}
          <input type="checkbox" className="size-4" checked={view.totals} onChange={() => change({ totals: !view.totals })} />
        </label>
      ) : null}
    </>
  );
}

export function ColumnsList({ columns, view, change, pinnable = false }: ColumnsListProps) {
  const { t } = useTranslation();
  const [drag, setDrag] = useState<Drag | null>(null);
  const list = useRef<HTMLUListElement | null>(null);
  const mark = useListSlide(list);
  const [find, setFind] = useState('');
  const needle = find.trim().toLocaleLowerCase();
  const sides = pinnable ? (['start', undefined, 'end'] as const) : [undefined];
  const listed = pinnable ? sides.flatMap((side) => view.order.filter((id) => view.pins[id] === side)) : view.order;
  const found = listed.filter((id) => columns.find((c) => c.id === id)!.label.toLocaleLowerCase().includes(needle));
  const spanOf = (id: string) => {
    const same = pinnable ? listed.filter((other) => view.pins[other] === view.pins[id]) : listed;
    return { low: listed.indexOf(same[0]!), high: listed.indexOf(same.at(-1)!) };
  };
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
    const { low, high } = spanOf(drag.id);
    const dy = Math.min((high - drag.from) * ROW, Math.max((low - drag.from) * ROW, event.clientY - drag.startY));
    setDrag({ ...drag, dy, to: drag.from + Math.round(dy / ROW) });
  };
  const drop = () => {
    if (!drag) return;
    mark();
    if (drag.to !== drag.from) change({ order: moved(listed, drag.from, drag.to) });
    setDrag(null);
  };
  return (
    <>
    <SearchFilter label={t('smart.findColumn')} placeholder={t('smart.findColumn')} value={find} onChange={setFind} delay={0} className="min-w-0 flex-none" />
    {found.length ? null : <span role="status" className="px-1.5 py-1 text-sm text-muted-foreground">{t('smart.noColumn')}</span>}
    <ul ref={list} style={pinnable ? { minHeight: ROW * 2 } : undefined} className={cn('m-0 flex list-none flex-col p-0', pinnable && 'overflow-y-auto', drag && 'select-none')}>
      {found.map((id) => {
        const i = listed.indexOf(id);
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
            className={cn('relative flex shrink-0 items-center gap-1 rounded-lg bg-popover pe-1.5', drag && !held && 'transition-transform duration-200', held ? 'z-10 bg-accent shadow-lg' : 'hover:bg-accent/60')}
          >
            <button
              type="button"
              data-no-tip
              disabled={Boolean(needle)}
              aria-label={t('smart.move', { label: column.label })}
              className="flex h-full w-8 shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground hover:text-strong active:cursor-grabbing disabled:pointer-events-none disabled:opacity-40"
              onPointerDown={(event) => start(event, id, i)}
              onKeyDown={(event) => {
                const to = event.key === 'ArrowUp' ? i - 1 : event.key === 'ArrowDown' ? i + 1 : -1;
                const { low, high } = spanOf(id);
                if (to < low || to > high) return;
                event.preventDefault();
                mark();
                change({ order: moved(listed, i, to) });
              }}
            >
              <GripVertical className="size-4" aria-hidden />
            </button>
            <label className="flex h-full flex-1 cursor-pointer items-center justify-between gap-2 text-sm">
              {column.label}
              <input type="checkbox" className="size-4" checked={!view.hidden.includes(id)} onChange={() => change({ hidden: view.hidden.includes(id) ? view.hidden.filter((x) => x !== id) : [...view.hidden, id] })} />
            </label>
            {pinnable ? (['start', 'end'] as const).map((side) => {
              const on = view.pins[id] === side;
              const name = t(side === 'start' ? 'smart.pinStart' : 'smart.pinEnd', { label: column.label });
              return (
                <button key={side} type="button" aria-pressed={on} aria-label={name} title={name} onClick={() => change({ pins: togglePin(view.pins, id, side) })} className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', on ? 'bg-primary-text/12 text-primary-text' : 'text-muted-foreground hover:bg-accent hover:text-strong')}>
                  <Pin className={cn('size-3.5', side === 'start' ? 'rotate-90 rtl:-rotate-90' : '-rotate-90 rtl:rotate-90')} aria-hidden />
                </button>
              );
            }) : null}
          </li>
        );
      })}
    </ul>
    </>
  );
}

export function ColumnsMenu({ columns, view, change, reset, groups = [], onGroup, hasTotals, folding }: ColumnsMenuProps) {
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
            {groups.length ? (
              <label className="flex items-center justify-between gap-2 px-1.5 text-sm">
                {t('smart.groupBy')}
                <select value={view.group} onChange={(e) => onGroup(e.target.value)} className={cn(FILTER_CONTROL, 'max-w-[150px]')}>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
                  <option value="none">{t('smart.noGroups')}</option>
                </select>
              </label>
            ) : null}
            <ViewOptions hasTotals={hasTotals} folding={folding} view={view} change={change} />
            <span className="px-1.5 text-xs font-semibold text-strong">{t('smart.columns')}</span>
            <span className="px-1.5 pb-0.5 text-xs text-muted-foreground">{t('smart.columnsHint')}</span>
            <ColumnsList columns={columns} view={view} change={change} pinnable />
            <Button variant="ghost" size="sm" className="h-9 shrink-0" onClick={reset}>{t('smart.restore')}</Button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
