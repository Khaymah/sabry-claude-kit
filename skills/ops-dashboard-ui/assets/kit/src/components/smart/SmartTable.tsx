import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Download from 'lucide-react/dist/esm/icons/download.mjs';
import ListChecks from 'lucide-react/dist/esm/icons/list-checks.mjs';
import { SearchFilter } from '@/components/filters';
import { DataTable, Pagination, Reveal, TableRegion, type DataTableColumn, type DataTableSelection } from '@/components/shared';
import { Truncate } from '@/components/shared/Truncate';
import { CardSkeleton } from '@/components/skeleton';
import { usePhone } from '@/hooks/usePhone';
import type { Cell } from '@/lib/csv';
import { downloadTable } from '@/lib/download';
import { useColumnSlide } from '@/lib/flip';
import { formatNumber } from '@/lib/formatDate';
import { motionOff } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { ColumnsMenu } from './ColumnsMenu';
import { ExpandButton } from './ExpandButton';
import { PhoneAction } from './PhoneAction';
import { RowFacts } from './RowFacts';
import { SmartCards } from './SmartCards';
import { ViewSheet } from './ViewSheet';
import { arrange, reorderShown } from './tableColumns';
import { foldEvery, isFolded, toggleFold } from './tableGroups';
import { byGroup, domKey, groupKey, keptKeys, membersOf, pageOf, startsGroup } from './tableModel';
import { compare } from './tableSort';
import { totalsOf } from './tableTotals';
import { useColumnDrag } from './useColumnDrag';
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
  total?: 'sum' | 'count' | ((rows: T[]) => ReactNode);
  formatTotal?: (value: number) => ReactNode;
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
  totals?: Record<string, ReactNode>;
  groupSums?: Record<string, Record<string, ReactNode>>;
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
  expand?: (row: T) => ReactNode;
}

const NONE = 'none';
const TURN_MS = 170;
const FEW = 5;

export function SmartTable<T>({ id, rows, rowKey, onOpen, canOpen, columns, actions, groups = [], group: startGroup, lockGroup, sort = null, top, lead, help, tools, filters, notice, action, selection, emptyText, exportName, remote, loading, resetKey = '', asGiven = false, expand }: SmartTableProps<T>) {
  const { t } = useTranslation();
  const [first, ...rest] = columns as [SmartColumn<T>, ...Array<SmartColumn<T>>];
  const { view, change: save, reset: restore } = useTableView(id, { order: rest.map((c) => c.id), hidden: rest.filter((c) => c.hidden).map((c) => c.id), sort, group: startGroup ?? groups[0]?.id ?? NONE, limit: LIMITS[0]!, pins: {}, folds: {}, totals: true });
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
    if (next.order || next.hidden || next.pins) markColumns();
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

  const group = groups.find((g) => g.id === (lockGroup ? startGroup ?? groups[0]?.id : view.group));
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
        .sort((a, b) => byGroup(a.bucket, b.bucket) || (by && active ? compare(by.value(a.row), by.value(b.row), active.dir) : 0));
  const total = remote ? remote.total : sorted.length;
  const cursor = remote?.cursor;
  const fold = group ? view.folds[group.id] : undefined;
  const { shown, pages, current, shut, range } = pageOf(sorted, { grouped: Boolean(group), fold, page, limit: view.limit, server: remote ? { total, hasNext: cursor?.hasNext } : undefined });
  const members = group && !remote ? membersOf(sorted) : new Map<string, T[]>();
  const countOf = (key: string) => (remote ? remote.groupTotals?.[key] : members.get(key)?.length);

  const pending = remote?.pending ?? loading ?? false;
  const arranged = arrange(view.order, view.hidden, view.pins);
  const columnOf = (x: string) => rest.find((c) => c.id === x)!;
  const shownColumns = [...arranged.start, ...arranged.middle, ...arranged.end].map(columnOf);
  const headDown = useColumnDrag(region, arranged.middle, markColumns, (from, to) => change({ order: reorderShown(view.order, arranged.middle, from, to) }));

  const buckets = new Map(shown.map((x) => [rowKey(x.row), x.bucket]));
  const foldedRow = (row: T) => Boolean(group) && isFolded(fold, groupKey(buckets.get(rowKey(row))!));
  const setFold = (next: NonNullable<typeof fold>) => change({ folds: { ...view.folds, [group!.id]: next } });
  const folding = group ? { shut, server: Boolean(remote), toggle: () => { setFold(foldEvery(!shut)); if (!remote) setPage(1); } } : undefined;

  const totalled = [first, ...shownColumns].filter((c) => (remote ? remote.totals?.[c.id] !== undefined : c.total));
  const hasTotals = remote ? Boolean(remote.totals && Object.keys(remote.totals).length) : columns.some((c) => c.total);
  const sums = view.totals && total > 0 && totalled.length ? (remote ? remote.totals! : totalsOf(totalled, sorted.map((x) => x.row), formatNumber)) : undefined;
  const groupSums = (key: string): Record<string, ReactNode> | undefined => {
    const summed = [first, ...shownColumns].filter((c) => c.total !== 'count');
    const all = remote ? remote.groupSums?.[key] : members.has(key) ? totalsOf(summed, members.get(key)!, formatNumber) : undefined;
    const kept = [first, ...shownColumns].filter((c) => all?.[c.id] !== undefined).map((c) => [c.id, all![c.id]] as const);
    return kept.length ? Object.fromEntries(kept) : undefined;
  };

  const uid = useId();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  if (!pending) {
    const visible = new Set(shown.filter((x) => !foldedRow(x.row)).map((x) => rowKey(x.row)));
    if (keptKeys(open, visible) !== open) setOpen(keptKeys(open, visible));
    if (keptKeys(leaving, visible) !== leaving) setLeaving(keptKeys(leaving, visible));
  }
  const without = (set: ReadonlySet<string>, key: string) => new Set([...set].filter((x) => x !== key));
  const toggleRow = (key: string) => {
    if (open.has(key)) {
      setOpen(without(open, key));
      if (!motionOff()) setLeaving(new Set([...leaving, key]));
    } else {
      setOpen(new Set([...open, key]));
      setLeaving(without(leaving, key));
    }
  };
  const nameOfRow = (row: T) => first.text?.(row) ?? String(first.value(row) ?? rowKey(row));
  const expandButton = expand ? (row: T) => <ExpandButton open={open.has(rowKey(row))} name={nameOfRow(row)} controls={`${uid}${domKey(rowKey(row))}`} onClick={() => toggleRow(rowKey(row))} /> : undefined;
  const summary = expand ? (row: T) => {
    const key = rowKey(row);
    if (!open.has(key) && !leaving.has(key)) return null;
    return (
      <Reveal id={`${uid}${domKey(key)}`} open={open.has(key)} onClosed={() => setLeaving((set) => without(set, key))}>
        <div className={phone ? 'border-t border-row-line pt-2' : 'px-2.5 py-2 whitespace-normal'}>{expand(row)}</div>
      </Reveal>
    );
  } : undefined;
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
    ...(expandButton ? [{ id: '__expand', header: <span className="sr-only">{t('smart.details')}</span>, pin: 'start' as const, headerClassName: 'w-10 pe-0', cellClassName: 'w-10 pe-0', skeleton: <span />, cell: expandButton }] : []),
    toColumn(first, 'start'),
    ...arranged.start.map((x) => toColumn(columnOf(x), 'start')),
    ...arranged.middle.map((x) => ({ ...toColumn(columnOf(x)), movable: true })),
    ...arranged.end.map((x) => toColumn(columnOf(x), 'end')),
    ...(actions ? [{ id: '__actions', header: <span className="sr-only">{t('common.actions')}</span>, pin: 'end' as const, skeleton: <span />, cell: actions }] : []),
  ];
  const heading = (i: number) => {
    if (!group || !shown[i] || !startsGroup(shown, i)) return null;
    const { bucket: b } = shown[i]!;
    const key = groupKey(b);
    return { key, label: b.label, count: countOf(key), folded: isFolded(fold, key), onToggle: () => setFold(toggleFold(fold, key)) };
  };
  const regroup = (next: string) => turn(() => { change({ group: next, sort: null }); setPage(1); });
  const sumsList = (values: Record<string, ReactNode> | undefined) => (values ? [first, ...shownColumns].filter((c) => values[c.id] !== undefined).map((c) => ({ label: c.short ?? c.label, value: values[c.id] })) : undefined);
  const search = <SearchFilter label={t('smart.search')} placeholder={t('smart.search')} value={query} onChange={(v) => { setQuery(v); setPage(1); }} className={phone ? 'min-w-0 flex-1' : lead ? 'max-w-[220px]' : 'max-w-[320px]'} />;
  const blurred = turning || (remote?.refetching ?? false);
  const pager = (
    <Pagination
      page={current}
      limit={view.limit}
      rowCount={shown.length}
      totalCount={cursor ? undefined : total}
      pages={range ? pages : undefined}
      range={range}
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
    const selectable = selection ? shown.filter((x) => selection.isSelectable?.(x.row) !== false && !foldedRow(x.row)).map((x) => rowKey(x.row)) : [];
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
            {cursor ? null : <ViewSheet columns={rest} sortable={columns.filter((c) => c.sortable !== false)} groups={lockGroup ? [] : groups} view={view} sort={active} change={(next) => { change(next); setPage(1); }} reset={reset} onExport={exportTable} hasTotals={hasTotals} folding={folding} />}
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
          <SmartCards rows={shown.map((x) => x.row)} rowKey={rowKey} columns={[first, ...shownColumns]} groupAt={(i) => { const head = heading(i); return head ? { ...head, totals: sumsList(groupSums(head.key)) } : null; }} isFolded={foldedRow} expandButton={expandButton} expanded={summary} onOpen={onOpen} canOpen={canOpen} actions={actions} selection={picking ? selection : undefined} emptyText={emptyText ?? t('dataTable.noData')} blurred={blurred} />
        )}
        {sums && !pending ? (
          <div data-totals className="rounded-2xl border border-border bg-muted p-2.5">
            <span className="mb-1 block text-[13px] font-semibold text-strong">{t('smart.totals')}</span>
            <RowFacts items={sumsList(sums)!} />
          </div>
        ) : null}
        {pages > 1 ? pager : null}
        {action && !picking ? <><span aria-hidden className="h-12 shrink-0" /><PhoneAction>{action}</PhoneAction></> : null}
      </div>
    );
  }
  return (
    <div ref={region} data-fill={Math.max(total, peak) > LIMITS[0]! || undefined} className="flex min-h-0 flex-1 flex-col gap-1.5">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {lead ? <div className={cn('flex min-w-0 max-w-full items-center gap-1', groups.length ? 'flex-[999_1_max-content]' : 'flex-[999_1_440px]')}><div className="min-w-0">{lead}</div>{help}</div> : null}
        <div className={cn('flex min-w-0 max-w-full flex-wrap items-center gap-1.5', lead ? 'flex-[1_1_auto]' : 'flex-1')}>
          {tools ?? (cursor ? null : search)}
          {filters}
          <span className="ms-auto max-sm:hidden" aria-hidden />
          {lead ? null : help}
          {exportTable ? <button type="button" aria-label={t('smart.export')} title={t('smart.export')} onClick={exportTable} className="flex size-8 shrink-0 items-center justify-center rounded-[10px] border border-input text-muted-foreground hover:bg-accent hover:text-strong"><Download className="size-4" aria-hidden /></button> : null}
          <ColumnsMenu columns={rest} view={view} change={change} reset={reset} groups={lockGroup ? [] : groups} onGroup={regroup} hasTotals={hasTotals} folding={folding} />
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
          groupBefore={group ? (_, i) => { const head = heading(i); return head ? { ...head, totals: groupSums(head.key) } : null; } : undefined}
          isFolded={group ? foldedRow : undefined}
          footer={sums ? { ...sums, [first.id]: <span className="inline-flex items-center gap-1.5"><span className="font-medium text-muted-foreground">{t('smart.totals')}</span>{sums[first.id]}</span> } : undefined}
          renderExpanded={summary}
          expandedFlush={Boolean(expand)}
          onHeadPointerDown={headDown}
        />
        {pager}
      </TableRegion>
    </div>
  );
}
