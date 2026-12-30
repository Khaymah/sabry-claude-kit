import type { ComponentProps, ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import ListChecks from 'lucide-react/dist/esm/icons/list-checks.mjs';
import type { DataTableSelection } from '@/components/shared';
import { CardSkeleton } from '@/components/skeleton';
import { cn } from '@/lib/utils';
import { PhoneAction } from './PhoneAction';
import { RowFacts } from './RowFacts';
import { SmartCards, type SmartCardsProps } from './SmartCards';

export interface PhoneTableProps<T> {
  region: RefObject<HTMLDivElement | null>;
  lead?: ReactNode;
  help?: ReactNode;
  tools?: ReactNode;
  find: ReactNode;
  filters: ReactNode;
  few: boolean;
  unfiltered: boolean;
  served: boolean;
  menu?: ReactNode;
  notes: ReactNode;
  selection?: DataTableSelection<T>;
  picking: boolean;
  onPicking: (next: boolean) => void;
  pending: boolean;
  cards: SmartCardsProps<T>;
  sums?: ComponentProps<typeof RowFacts>['items'];
  pager?: ReactNode;
  action?: ReactNode;
}

export function PhoneTable<T>({ region, lead, help, tools, find, filters, few, unfiltered, served, menu, notes, selection, picking, onPicking, pending, cards, sums, pager, action }: PhoneTableProps<T>) {
  const { t } = useTranslation();
  const selectable = selection ? cards.rows.filter((row) => selection.isSelectable?.(row) !== false && !cards.isFolded?.(row)).map(cards.rowKey) : [];
  const every = selectable.length > 0 && selectable.every((key) => selection!.selected.has(key));
  const bare = few && !tools && unfiltered;
  return (
    <div ref={region} className="flex min-w-0 flex-col gap-2">
      {lead ? <div className="flex min-w-0 items-center gap-1"><div className="min-w-0 flex-1">{lead}</div>{help}</div> : null}
      {bare || (served && !tools && unfiltered && !selection) ? null : (
        <div className="flex min-w-0 items-center gap-1.5">
          {tools ? <div className="row-scroll min-w-0 flex-1">{tools}</div> : served ? <span className="flex-1" aria-hidden /> : find}
          {lead ? null : help}
          {filters}
          {selection && selectable.length ? (
            <button type="button" aria-pressed={picking} aria-label={t('smart.pickMany')} onClick={() => { if (picking) selection.onChange(new Set()); onPicking(!picking); }} className={cn('flex size-10 shrink-0 items-center justify-center rounded-[10px] border', picking ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-input bg-muted text-muted-foreground')}>
              <ListChecks className="size-[18px]" aria-hidden />
            </button>
          ) : null}
          {menu}
        </div>
      )}
      {picking && selection ? (
        <button type="button" onClick={() => { const next = new Set(selection.selected); selectable.forEach((key) => (every ? next.delete(key) : next.add(key))); selection.onChange(next); }} className="flex min-h-10 items-center justify-between rounded-xl bg-muted px-3 text-sm text-foreground">
          <span>{t(every ? 'smart.unpickShown' : 'smart.pickShown', { total: selectable.length })}</span>
          <bdi className="text-muted-foreground">{selection.selected.size}</bdi>
        </button>
      ) : null}
      {notes}
      {pending ? (
        <div role="status" aria-busy="true" className="flex flex-col gap-1.5">{Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)}</div>
      ) : (
        <SmartCards {...cards} />
      )}
      {sums && !pending ? (
        <div data-totals className="rounded-2xl border border-border bg-muted p-2.5">
          <span className="mb-1 block text-[13px] font-semibold text-strong">{t('smart.totals')}</span>
          <RowFacts items={sums} />
        </div>
      ) : null}
      {pager}
      {action && !picking ? <><span aria-hidden className="h-12 shrink-0" /><PhoneAction>{action}</PhoneAction></> : null}
    </div>
  );
}
