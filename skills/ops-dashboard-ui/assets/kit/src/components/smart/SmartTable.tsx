import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ActiveFilters, FilterReportContext, FilterSlotContext, MoreFilters, SearchFilter } from '@/components/filters';
import { DataTable, Pagination, TableRegion, type DataTableColumn, type DataTableSelection } from '@/components/shared';
import { Truncate } from '@/components/shared/Truncate';
import { usePhone } from '@/hooks/usePhone';
import type { Cell } from '@/lib/csv';
import { downloadTable } from '@/lib/download';
import { useColumnSlide } from '@/lib/flip';
import { formatNumber } from '@/lib/formatDate';
import { motionOff } from '@/lib/motion';
import type { ColumnFilter, Condition } from './conditions';
import { inOrder, type CellChange, type EditResult, type Hold, type RowMove } from './editModel';
import { PhoneTable } from './PhoneTable';
import { keptSelection } from './rules';
import { nextSort } from './tableSort';
import { TableToolbar } from './TableToolbar';
import { arrange, reorderShown } from './tableColumns';
import { totalsOf } from './tableTotals';
import { useColumnDrag } from './useColumnDrag';
import { useConditions } from './useConditions';
import { useGroupFolds } from './useGroupFolds';
import { useRowSummaries } from './useRowSummaries';
import { useTableEditing, type Placed } from './useTableEditing';
import { useEmptyText, useFilterReports } from './useTableFilters';
import { searchOf, useTableRows } from './useTableRows';
import { ViewSheet } from './ViewSheet';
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
  filter?: ColumnFilter<T>;
  edit?: { options: Array<{ value: string; label: string }>; of?: (row: T) => string; can?: (row: T) => boolean };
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
  conditions?: boolean;
  countFor?: (conditions: Condition[]) => Promise<number>;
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
  onEdit?: (changes: CellChange[]) => Promise<EditResult>;
  onMove?: (move: RowMove) => Promise<EditResult>;
  onReload?: () => unknown;
  narrowed?: boolean;
}

const NONE = 'none';
const TURN_MS = 170;
const FEW = 5;

export function SmartTable<T>({ id, rows, rowKey, onOpen, canOpen, columns, actions, groups = [], group: startGroup, lockGroup, sort = null, top, lead, help, tools, filters, notice, action, selection, emptyText, exportName, remote, loading, resetKey = '', asGiven = false, expand, onEdit, onMove, onReload, narrowed }: SmartTableProps<T>) {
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
  const active = asGiven ? null : (view.sort ?? (group?.sort ? { id: group.sort, dir: 'ASC' as const } : sort));

  const keeps = searchOf(columns, query);
  const where = useConditions<T>({
    table: id,
    columns,
    rows,
    search: keeps,
    remote,
    scope: `${query}\n${resetKey}`,
    onApply: (matches) => {
      setPage(1);
      if (!selection?.selected.size) return;
      const { kept, dropped } = keptSelection(selection.selected, rows, rowKey, matches, Boolean(remote));
      if (!dropped) return;
      selection.onChange(kept);
      toast.info(remote ? t('smart.selectionCleared') : t('smart.dropped', { count: dropped, formatted: formatNumber(dropped) }));
    },
  });
  const reports = useFilterReports(region);
  const [lastWhere, setLastWhere] = useState(where.key);
  if (lastWhere !== where.key) {
    setLastWhere(where.key);
    setPage(1);
  }

  const asked: TableQuery = { page, limit: view.limit, search: query, sort: active, group: group?.id ?? null, conditions: remote?.conditions ? where.applied : undefined };
  const signature = JSON.stringify(asked);
  const tell = useRef(remote?.onQuery);
  useEffect(() => {
    tell.current = remote?.onQuery;
  });
  useEffect(() => {
    tell.current?.(JSON.parse(signature) as TableQuery);
  }, [signature]);

  const [order, setOrder] = useState<string[] | null>(null);
  const [hold, setHold] = useState<Hold<Placed<T>> | null>(null);
  const holdSig = JSON.stringify([query, where.key, active, group?.id, resetKey, remote ? page : 0]);
  if (hold && hold.sig !== holdSig) setHold(null);

  const list = useTableRows({ rows: inOrder(rows, rowKey, order), rowKey, hold: hold?.sig === holdSig ? hold : null, columns, keeps: (row) => keeps(row) && (where.match?.(row) ?? true), group, top, active, remote, view, page });
  const { sorted, total, members, shown, pages, current, range } = list;
  const cursor = remote?.cursor;

  const pending = remote?.pending ?? loading ?? false;
  const arranged = arrange(view.order, view.hidden, view.pins);
  const columnOf = (x: string) => rest.find((c) => c.id === x)!;
  const shownColumns = [...arranged.start, ...arranged.middle, ...arranged.end].map(columnOf);
  const headDown = useColumnDrag(region, arranged.middle, markColumns, (from, to) => change({ order: reorderShown(view.order, arranged.middle, from, to) }));

  const { foldedRow, folding, heading } = useGroupFolds({ region, rowKey, group, list, remote, view, change, setPage });

  const totalled = [first, ...shownColumns].filter((c) => (remote ? remote.totals?.[c.id] !== undefined : c.total));
  const hasTotals = remote ? Boolean(remote.totals && Object.keys(remote.totals).length) : columns.some((c) => c.total);
  const sums = view.totals && total > 0 && totalled.length ? (remote ? remote.totals! : totalsOf(totalled, sorted.map((x) => x.row), formatNumber)) : undefined;
  const groupSums = (key: string): Record<string, ReactNode> | undefined => {
    const summed = [first, ...shownColumns].filter((c) => c.total !== 'count');
    const all = remote ? remote.groupSums?.[key] : members.has(key) ? totalsOf(summed, members.get(key)!, formatNumber) : undefined;
    const kept = [first, ...shownColumns].filter((c) => all?.[c.id] !== undefined).map((c) => [c.id, all![c.id]] as const);
    return kept.length ? Object.fromEntries(kept) : undefined;
  };

  const nameOfRow = (row: T) => first.text?.(row) ?? String(first.value(row) ?? rowKey(row));
  const { expandButton, summary } = useRowSummaries({ rowKey, nameOf: nameOfRow, expand, pending, phone, visible: () => new Set(shown.filter((x) => !foldedRow(x.row)).map((x) => rowKey(x.row))) });
  const narrowedBy = query !== '' ? 'searched' : where.applied.length > 0 || reports.count > 0 || narrowed ? 'filtered' : '';
  const blocked = pending ? 'loading' : group && !view.sort ? 'grouped' : active ? 'sorted' : group ? 'grouped' : narrowedBy;
  const editor = useTableEditing({
    region, columns, rows, rowKey, nameOf: nameOfRow, sorted, shown, isFolded: foldedRow, holdSig, setHold, setOrder,
    offset: remote ? (current - 1) * view.limit : 0,
    total,
    remote: Boolean(remote),
    strays: list.strays,
    follow: (index) => { if (!remote) setPage(Math.floor(index / view.limit) + 1); },
    blocked: onMove ? blocked : '',
    onEdit,
    onMove,
    onReload,
  });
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
    cellClassName: editor.editing && c.edit ? 'group/cell relative' : undefined,
    cell: (row) => {
      const content = editor.decorate(c).cell(row);
      return typeof content === 'string' ? <Truncate>{content}</Truncate> : content;
    },
  });
  const table: Array<DataTableColumn<T>> = [
    ...(editor.moveColumn ? [editor.moveColumn] : []),
    ...(expandButton ? [{ id: '__expand', header: <span className="sr-only">{t('smart.details')}</span>, pin: 'start' as const, headerClassName: 'w-10 pe-0', cellClassName: 'w-10 pe-0', skeleton: <span />, cell: expandButton }] : []),
    toColumn(first, 'start'),
    ...arranged.start.map((x) => toColumn(columnOf(x), 'start')),
    ...arranged.middle.map((x) => ({ ...toColumn(columnOf(x)), movable: true })),
    ...arranged.end.map((x) => toColumn(columnOf(x), 'end')),
    ...(actions ? [{ id: '__actions', header: <span className="sr-only">{t('common.actions')}</span>, pin: 'end' as const, skeleton: <span />, cell: actions }] : []),
  ];
  const regroup = (next: string) => turn(() => { change({ group: next, sort }); setPage(1); });
  const sumsList = (values: Record<string, ReactNode> | undefined) => (values ? [first, ...shownColumns].filter((c) => values[c.id] !== undefined).map((c) => ({ label: c.short ?? c.label, value: values[c.id] })) : undefined);
  const find = <SearchFilter label={t('smart.search')} placeholder={t('smart.search')} value={query} onChange={(v) => { setQuery(v); setPage(1); }} className={phone ? 'min-w-0 flex-1' : lead ? 'max-w-[220px]' : 'max-w-[320px]'} />;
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

  const own = where.slot && { ...where.slot, claimButton: undefined, claimPills: undefined };
  const filterButtons = (
    <FilterReportContext value={reports.report}>
      <FilterSlotContext value={where.slot}>{filters}</FilterSlotContext>
      {where.slot && !where.buttonTaken ? <FilterSlotContext value={own}><MoreFilters label={t('smart.filter')} /></FilterSlotContext> : null}
    </FilterReportContext>
  );
  const notes = (
    <FilterReportContext value={reports.report}>
      {where.slot?.pills.length && !where.pillsTaken ? <FilterSlotContext value={own}><ActiveFilters filters={[]} onClearAll={() => {}} /></FilterSlotContext> : null}
      <FilterSlotContext value={where.slot}>{notice}</FilterSlotContext>
    </FilterReportContext>
  );
  const really = !remote && !rows.length && !reports.count;
  const empty = useEmptyText({
    searched: !really && query !== '',
    filtered: !really && (where.applied.length > 0 || reports.count > 0),
    emptyText,
    onClear: () => {
      setQuery('');
      setPage(1);
      reports.report.removed(null);
      reports.clear();
      where.clear();
    },
  });

  if (phone) {
    return (
      <><PhoneTable<T>
        region={region}
        lead={lead}
        help={help}
        tools={tools}
        find={find}
        filters={filterButtons}
        few={!remote && rows.length <= FEW}
        unfiltered={!filters && !where.slot}
        served={Boolean(cursor)}
        menu={cursor ? null : <ViewSheet columns={rest} sortable={columns.filter((c) => c.sortable !== false)} groups={lockGroup ? [] : groups} view={view} sort={active} change={(next) => { change(next); setPage(1); }} reset={reset} onGroup={regroup} onExport={exportTable} hasTotals={hasTotals} folding={folding} />}
        notes={notes}
        selection={selection}
        picking={picking}
        onPicking={setPicking}
        pending={pending}
        cards={{ rows: shown.map((x) => x.row), rowKey, columns: [first, ...shownColumns].map(editor.decorate), groupAt: (i) => { const head = heading(i); return head ? { ...head, totals: sumsList(groupSums(head.key!)) } : null; }, isFolded: foldedRow, expandButton, expanded: summary, onOpen, canOpen, actions, moves: editor.cardMoves, selection: picking ? selection : undefined, emptyText: empty, blurred }}
        sums={sums ? sumsList(sums) : undefined}
        pager={pages > 1 ? pager : null}
        action={action}
      />{editor.extras}</>
    );
  }
  return (
    <div ref={region} {...editor.handlers} data-fill={Math.max(total, peak) > LIMITS[0]! || undefined} className="flex min-h-0 flex-1 flex-col gap-1.5">
      <TableToolbar
        lead={lead}
        roomy={groups.length > 0 || Boolean(filters || where.slot)}
        help={help}
        find={tools ?? (cursor ? null : find)}
        filters={filterButtons}
        onExport={exportTable}
        exports={Boolean(exportTable) || Boolean(exportName && pending)}
        menu={{ columns: rest, view, change, reset, groups: lockGroup ? [] : groups, onGroup: regroup, hasTotals, folding }}
        action={action}
      />
      {notes}
      {editor.extras}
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
          emptyText={empty}
          minWidthClassName="min-w-full"
          steady
          blurred={blurred}
          sortKey={active?.id}
          sortDir={active?.dir}
          onSort={(key) => turn(() => { const next = nextSort(active, key, sort?.id === key ? sort.dir : 'ASC'); change({ sort: next }); setPage(1); })}
          groupBefore={group ? (_, i) => { const head = heading(i); return head ? { ...head, totals: groupSums(head.key!) } : null; } : undefined}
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
