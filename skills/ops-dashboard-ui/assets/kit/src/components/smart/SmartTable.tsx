import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Download from 'lucide-react/dist/esm/icons/download.mjs';
import ListChecks from 'lucide-react/dist/esm/icons/list-checks.mjs';
import { SearchFilter } from '@/components/filters';
import { FILTER_CONTROL } from '@/components/filters/styles';
import { DataTable, Pagination, TableRegion, type DataTableColumn, type DataTableSelection } from '@/components/shared';
import { Truncate } from '@/components/shared/Truncate';
import { CardSkeleton } from '@/components/skeleton';
import { usePhone } from '@/hooks/usePhone';
import type { Cell } from '@/lib/csv';
import { downloadTable } from '@/lib/download';
import { useColumnSlide } from '@/lib/flip';
import { motionOff } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { ColumnsMenu } from './ColumnsMenu';
import { PhoneAction } from './PhoneAction';
import { SmartCards } from './SmartCards';
import { ViewSheet } from './ViewSheet';
import { compare } from './tableSort';
import { LIMITS, useTableView, type Bucket, type TableQuery, type TableView } from './tableView';

export interface SmartColumn<T> {
  id: string;
  label: string;
  cell: (row: T) => ReactNode;
  value: (row: T) => string | number | null;
  text?: (row: T) => string;
  out?: (row: T) => Cell;
  hidden?: boolean;
  sortable?: boolean;
  short?: string;
  card?: 'title' | 'badge' | 'fact' | 'wide' | 'contact' | 'hide';
  skeleton?: ReactNode;
}

export interface GroupDef<T> {
  id: string;
  label: string;
  of: (row: T) => Bucket;
  sort?: string;
}

export interface RemoteTable<T> {
  total: number;
  pending: boolean;
  refetching: boolean;
  onQuery: (query: TableQuery) => void;
  groupTotals?: Record<string, number>;
  exportRows?: () => Promise<T[]>;
  cursor?: { hasNext: boolean; page?: number };
}

export interface SmartTableProps<T> {
  id: string;
  rows: T[];
  rowKey: (row: T) => string;
  onOpen?: (row: T) => void;
  canOpen?: (row: T) => boolean;
  columns: Array<SmartColumn<T>>;
  actions?: (row: T) => ReactNode;
  groups?: Array<GroupDef<T>>;
  group?: string;
  lockGroup?: boolean;
  sort?: TableView['sort'];
  top?: { label: string; is: (row: T) => boolean };
  lead?: ReactNode;
  help?: ReactNode;
  tools?: ReactNode;
  filters?: ReactNode;
  notice?: ReactNode;
  action?: ReactNode;
  selection?: DataTableSelection<T>;
  emptyText?: string;
  exportName?: string;
  remote?: RemoteTable<T>;
  loading?: boolean;
  resetKey?: string;
  asGiven?: boolean;
}

const NONE = 'none';
const TURN_MS = 170;
const FEW = 5;

export function SmartTable<T>({ id, rows, rowKey, onOpen, canOpen, columns, actions, groups = [], group: startGroup, lockGroup, sort = null, top, lead, help, tools, filters, notice, action, selection, emptyText, exportName, remote, loading, resetKey = '', asGiven = false }: SmartTableProps<T>) {
  const { t } = useTranslation();
  const [first, ...rest] = columns as [SmartColumn<T>, ...Array<SmartColumn<T>>];
  const { view, change: save, reset: restore } = useTableView(id, { order: rest.map((c) => c.id), hidden: rest.filter((c) => c.hidden).map((c) => c.id), sort, group: startGroup ?? groups[0]?.id ?? NONE, limit: LIMITS[0]! });
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [peak, setPeak] = useState(rows.length);
  if (rows.length > peak) setPeak(rows.length);
  const [lastReset, setLastReset] = useState(resetKey);
  if (lastReset !== resetKey) {
    setLastReset(resetKey);
    setPage(1);
  }
  const given = remote?.cursor?.page;
  const [lastGiven, setLastGiven] = useState(given);
  if (lastGiven !== given) {
    setLastGiven(given);
    if (given !== undefined) setPage(given);
  }
  const [turning, setTurning] = useState(false);
  const phone = usePhone();
  const [picking, setPicking] = useState(false);
  const region = useRef<HTMLDivElement | null>(null);
  const markColumns = useColumnSlide(region);
  const change = (next: Partial<TableView>) => {
    if (next.order || next.hidden) markColumns();
    save(next);
  };
  const reset = () => {
    markColumns();
    restore();
  };
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const turn = (update: () => void) => {
    window.clearTimeout(timer.current);
    if (motionOff()) {
      update();
      return;
    }
    setTurning(true);
    timer.current = window.setTimeout(() => {
      update();
      region.current?.querySelector('[data-table-wrapper]')?.scrollTo({ top: 0 });
      if (phone) region.current?.scrollIntoView({ block: 'start' });
      timer.current = window.setTimeout(() => setTurning(false), 40);
    }, TURN_MS);
  };

  const group = groups.find((g) => g.id === (lockGroup ? (startGroup ?? groups[0]?.id) : view.group));
  const active = asGiven ? null : (view.sort ?? (group?.sort ? { id: group.sort, dir: 'ASC' as const } : null));

  const asked: TableQuery = { page, limit: view.limit, search: query, sort: active, group: group?.id ?? null };
  const signature = JSON.stringify(asked);
  const tell = useRef(remote?.onQuery);
  useEffect(() => {
    tell.current = remote?.onQuery;
  });
  useEffect(() => {
    tell.current?.(JSON.parse(signature) as TableQuery);
  }, [signature]);

  const by = active ? columns.find((c) => c.id === active.id) : undefined;
  const bucket = (row: T): Bucket => (group ? (top?.is(row) ? { rank: -1, label: top.label } : group.of(row)) : { rank: 0, label: '' });
  const words = (row: T) => columns.map((c) => c.text?.(row) ?? c.value(row)).filter((x) => typeof x === 'string').join(' ');
  const placed = rows.map((row) => ({ row, bucket: bucket(row) }));
  const sorted = remote
    ? placed
    : placed
        .filter(({ row }) => !query || words(row).toLowerCase().includes(query.toLowerCase()))
        .sort((a, b) => a.bucket.rank - b.bucket.rank || a.bucket.label.localeCompare(b.bucket.label) || (by && active ? compare(by.value(a.row), by.value(b.row), active.dir) : 0));
  const total = remote ? remote.total : sorted.length;
  const cursor = remote?.cursor;
  const pages = cursor ? page + (cursor.hasNext ? 1 : 0) : Math.max(1, Math.ceil(total / view.limit));
  const current = Math.min(page, pages);
  const shown = remote ? sorted : sorted.slice((current - 1) * view.limit, current * view.limit);
  const totals = new Map<string, number>(Object.entries(remote?.groupTotals ?? {}));
  if (group && !remote) sorted.forEach((x) => totals.set(x.bucket.label, (totals.get(x.bucket.label) ?? 0) + 1));

  const shownColumns = view.order.filter((x) => !view.hidden.includes(x)).map((x) => rest.find((c) => c.id === x)!);
  const exportTable = exportName && total && (!remote || remote.exportRows) ? () => {
    const out = [first, ...shownColumns];
    const give = (list: T[]) => downloadTable(exportName, out.map((c) => c.label), list.map((row) => out.map((c) => (c.out ?? c.text ?? c.value)(row))));
    if (remote?.exportRows) void remote.exportRows().then(give);
    else give(sorted.map((x) => x.row));
  } : undefined;

  const toColumn = (c: SmartColumn<T>, pin?: 'start' | 'end'): DataTableColumn<T> => ({
    id: c.id,
    header: c.label,
    sortKey: c.sortable === false ? undefined : c.id,
    pin,
    skeleton: c.skeleton,
    cell: (row) => {
      const content = c.cell(row);
      return typeof content === 'string' ? <Truncate>{content}</Truncate> : content;
    },
  });
  const table: Array<DataTableColumn<T>> = [
    toColumn(first, 'start'),
    ...shownColumns.map((c) => toColumn(c)),
    ...(actions ? [{ id: '__actions', header: <span className="sr-only">{t('common.actions')}</span>, pin: 'end' as const, skeleton: <span />, cell: actions }] : []),
  ];
  const heading = (i: number) => (group && shown[i] && (i === 0 || shown[i - 1]!.bucket.label !== shown[i]!.bucket.label) ? { label: shown[i]!.bucket.label, count: totals.get(shown[i]!.bucket.label) } : null);
  const search = <SearchFilter label={t('smart.search')} placeholder={t('smart.search')} value={query} onChange={(v) => { setQuery(v); setPage(1); }} className={phone ? 'min-w-0 flex-1' : lead ? 'max-w-[220px]' : 'max-w-[320px]'} />;
  const pending = remote?.pending ?? loading ?? false;
  const blurred = turning || (remote?.refetching ?? false);
  const pager = (
    <Pagination
      page={current}
      limit={view.limit}
      rowCount={shown.length}
      totalCount={cursor ? undefined : total}
      isFetching={pending}
      isFetched={!pending}
      hasNextPage={current < pages}
      hasPreviousPage={current > 1}
      onPrev={() => turn(() => setPage(current - 1))}
      onNext={() => turn(() => setPage(current + 1))}
      onPage={cursor ? undefined : (next) => turn(() => setPage(next))}
      pageSizeOptions={LIMITS}
      onPageSizeChange={phone || cursor ? undefined : (limit) => turn(() => { change({ limit }); setPage(1); })}
    />
  );

  if (phone) {
    const selectable = selection ? shown.filter((x) => selection.isSelectable?.(x.row) !== false).map((x) => rowKey(x.row)) : [];
    const every = selectable.length > 0 && selectable.every((key) => selection!.selected.has(key));
    const bare = !remote && rows.length <= FEW && !tools && !filters;
    return (
      <div ref={region} className="flex min-w-0 flex-col gap-2">
        {lead ? <div className="flex min-w-0 items-center gap-1"><div className="min-w-0 flex-1">{lead}</div>{help}</div> : null}
        {bare || (cursor && !tools && !filters && !selection) ? null : (
          <div className="flex min-w-0 items-center gap-1.5">
            {tools ? <div className="row-scroll min-w-0 flex-1">{tools}</div> : cursor ? <span className="flex-1" aria-hidden /> : search}
            {lead ? null : help}
            {filters}
            {selection && selectable.length ? (
              <button type="button" aria-pressed={picking} aria-label={t('smart.pickMany')} onClick={() => { if (picking) selection.onChange(new Set()); setPicking(!picking); }} className={cn('flex size-10 shrink-0 items-center justify-center rounded-[10px] border', picking ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-input bg-muted text-muted-foreground')}>
                <ListChecks className="size-[18px]" aria-hidden />
              </button>
            ) : null}
            {cursor ? null : <ViewSheet columns={rest} sortable={columns.filter((c) => c.sortable !== false)} groups={groups} view={view} sort={active} change={(next) => { change(next); setPage(1); }} reset={reset} onExport={exportTable} />}
          </div>
        )}
        {picking && selection ? (
          <button type="button" onClick={() => { const next = new Set(selection.selected); selectable.forEach((key) => (every ? next.delete(key) : next.add(key))); selection.onChange(next); }} className="flex min-h-10 items-center justify-between rounded-xl bg-muted px-3 text-sm text-foreground">
            <span>{t(every ? 'smart.unpickShown' : 'smart.pickShown', { total: selectable.length })}</span>
            <bdi className="text-muted-foreground">{selection.selected.size}</bdi>
          </button>
        ) : null}
        {notice}
        {pending ? (
          <div role="status" aria-busy="true" className="flex flex-col gap-1.5">{Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)}</div>
        ) : (
          <SmartCards rows={shown.map((x) => x.row)} rowKey={rowKey} columns={[first, ...shownColumns]} groupAt={heading} onOpen={onOpen} canOpen={canOpen} actions={actions} selection={picking ? selection : undefined} emptyText={emptyText ?? t('dataTable.noData')} blurred={blurred} />
        )}
        {pages > 1 ? pager : null}
        {action && !picking ? <><span aria-hidden className="h-12 shrink-0" /><PhoneAction>{action}</PhoneAction></> : null}
      </div>
    );
  }
  return (
    <div ref={region} data-fill={Math.max(total, peak) > LIMITS[0]! || undefined} className="flex min-h-0 flex-1 flex-col gap-1.5">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {lead ? <div className="flex min-w-0 max-w-full flex-[999_1_440px] items-center gap-1"><div className="min-w-0">{lead}</div>{help}</div> : null}
        <div className={cn('flex min-w-0 max-w-full flex-wrap items-center gap-1.5', lead ? 'flex-[1_1_auto]' : 'flex-1')}>
          {tools ?? (cursor ? null : search)}
          {filters}
          <span className="ms-auto max-sm:hidden" aria-hidden />
          {groups.length && !lockGroup ? (
            <select aria-label={t('smart.viewBy')} title={t('smart.viewBy')} value={view.group} onChange={(e) => { const next = e.target.value; turn(() => { change({ group: next, sort: null }); setPage(1); }); }} className={cn(FILTER_CONTROL, 'max-w-[118px] sm:max-w-[190px]')}>
              {groups.map((g) => <option key={g.id} value={g.id}>{t('smart.by', { label: g.label })}</option>)}
              <option value={NONE}>{t('smart.noGroups')}</option>
            </select>
          ) : null}
          {lead ? null : help}
          {exportTable ? <button type="button" aria-label={t('smart.export')} title={t('smart.export')} onClick={exportTable} className="flex size-8 shrink-0 items-center justify-center rounded-[10px] border border-input text-muted-foreground hover:bg-accent hover:text-strong"><Download className="size-4" aria-hidden /></button> : null}
          <ColumnsMenu columns={rest} view={view} change={change} reset={reset} />
          {action}
        </div>
      </div>
      {notice}
      <TableRegion>
        <DataTable
          columns={table}
          rows={shown.map((x) => x.row)}
          isLoading={pending}
          skeletonRows={Math.min(view.limit, 25)}
          getRowKey={rowKey}
          onRowClick={onOpen}
          canClick={canOpen}
          selection={selection}
          emptyText={emptyText}
          minWidthClassName="min-w-full"
          steady
          blurred={blurred}
          sortKey={active?.id}
          sortDir={active?.dir}
          onSort={(key) => turn(() => { change({ sort: active?.id === key ? { id: key, dir: active.dir === 'ASC' ? 'DESC' : 'ASC' } : { id: key, dir: 'ASC' } }); setPage(1); })}
          groupBefore={group ? (_, i) => heading(i) : undefined}
        />
        {pager}
      </TableRegion>
    </div>
  );
}
