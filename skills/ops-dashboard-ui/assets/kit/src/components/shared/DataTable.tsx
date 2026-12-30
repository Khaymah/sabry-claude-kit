import { Fragment, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Inbox from 'lucide-react/dist/esm/icons/inbox.mjs';
import { RefetchBar, TableBodySkeleton } from '@/components/skeleton';
import { useEdgeScroll } from '@/hooks/useEdgeScroll';
import { cn } from '@/lib/utils';
import { DataTableFooter } from './DataTableFooter';
import { DataTableGroupRow } from './DataTableGroupRow';
import { DataTableHead } from './DataTableHead';
import { DataTableRow } from './DataTableRow';
import { selectColumn } from './selectColumn';
import type { DataTableColumn, DataTableGroup, DataTableSelection, Pinning } from './tableTypes';
import { useDragSelect } from './useDragSelect';
import { useHeldWidths } from './useHeldWidths';
import { usePinnedColumns } from './usePinnedColumns';

export type { DataTableColumn, DataTableGroup, DataTableSelection } from './tableTypes';

export interface DataTableProps<T> {
  columns: Array<DataTableColumn<T>>;
  rows: T[];
  isLoading?: boolean;
  isRefetching?: boolean;
  skeletonRows?: number;
  emptyText?: ReactNode;
  minWidthClassName?: string;
  getRowKey?: (row: T, index: number) => string;
  onRowClick?: (row: T, index: number) => void;
  canClick?: (row: T) => boolean;
  renderExpanded?: (row: T, index: number) => ReactNode;
  sortKey?: string;
  sortDir?: 'ASC' | 'DESC';
  onSort?: (sortKey: string) => void;
  containerClassName?: string;
  tableWrapperClassName?: string;
  selection?: DataTableSelection<T>;
  groupBefore?: (row: T, index: number) => DataTableGroup | null;
  isFolded?: (row: T) => boolean;
  footer?: Record<string, ReactNode>;
  onHeadPointerDown?: (event: ReactPointerEvent<HTMLTableSectionElement>) => void;
  expandedFlush?: boolean;
  steady?: boolean;
  blurred?: boolean;
}

export function DataTable<T>({
  columns,
  rows,
  isLoading = false,
  isRefetching = false,
  skeletonRows,
  emptyText,
  minWidthClassName = 'min-w-[720px] md:min-w-full',
  getRowKey,
  onRowClick,
  canClick,
  renderExpanded,
  sortKey,
  sortDir,
  onSort,
  containerClassName,
  tableWrapperClassName = 'w-full overflow-auto',
  selection,
  groupBefore,
  isFolded,
  footer,
  onHeadPointerDown,
  expandedFlush = false,
  steady = false,
  blurred = false,
}: DataTableProps<T>) {
  const { t } = useTranslation();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const hintId = useId();
  const startDrag = useDragSelect(selection);
  const [reserved, setReserved] = useState({ rows: skeletonRows, height: 0 });
  const [generation, setGeneration] = useState({ refetching: isRefetching, count: 0 });
  if (reserved.rows !== skeletonRows) setReserved({ rows: skeletonRows, height: 0 });
  if (generation.refetching !== isRefetching) setGeneration({ refetching: isRefetching, count: generation.refetching ? generation.count + 1 : generation.count });

  useEffect(() => {
    const node = wrapperRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (getComputedStyle(node).maxHeight === 'none') return;
      const height = Math.ceil(node.getBoundingClientRect().height);
      setReserved((prev) => (height > prev.height ? { ...prev, height } : prev));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const keyOf = (row: T, index: number) => getRowKey?.(row, index) ?? String(index);
  const shown = rows.map((row, index) => {
    const folded = isFolded?.(row) ?? false;
    return { row, key: keyOf(row, index), folded, expanded: folded ? null : renderExpanded?.(row, index) };
  });
  const moved = shown.flatMap((x, i) => (x.folded ? [`f${i}`] : x.expanded ? [`e${i}`] : [])).join();
  const signature = steady ? `${isLoading ? 'loading' : ''}${columns.map((c) => c.id).sort().join()}${moved}` : '';
  const holding = useHeldWidths(wrapperRef, steady, signature, rows);

  const asked = selection ? [selectColumn(shown.filter((x) => !x.folded), keyOf, selection, t('dataTable.selectAll'), t('dataTable.selectRow')), ...columns] : columns;
  const { fitted: allColumns, styleOf } = usePinnedColumns(wrapperRef, asked);
  const pinning: Pinning<T> = {
    styleOf,
    classOf: (c) => (c.pin === 'end' ? 'pin-end' : c.pin === 'start' ? (selection && c.id !== '__select' ? 'pin-start pin-after-select' : 'pin-start') : undefined),
  };
  const { edges } = useEdgeScroll(wrapperRef, true, allColumns.map((c) => c.id).join(), false);
  const colCount = Math.max(1, allColumns.length);
  const empty = emptyText ?? t('dataTable.noData');

  return (
    <div className={cn('relative w-full data-table-container', containerClassName)} aria-busy={isLoading || isRefetching}>
      <RefetchBar active={isRefetching} />
      {onRowClick ? <span id={hintId} hidden>{t('dataTable.openHint')}</span> : null}
      <div ref={wrapperRef} data-table-wrapper data-hidden={[edges.left && 'left', edges.right && 'right'].filter(Boolean).join(' ') || undefined} className={cn(tableWrapperClassName)} style={reserved.height > 0 ? { minHeight: reserved.height } : holding?.height ? { minHeight: holding.height } : undefined}>
        <table className={cn('w-full text-start text-sm border-collapse', minWidthClassName)}>
          <DataTableHead columns={allColumns} pinning={pinning} widths={holding?.widths} sortKey={sortKey} sortDir={sortDir} onSort={onSort} onPointerDown={onHeadPointerDown} />
          <tbody key={isLoading ? 'skeleton' : generation.count} className={cn(isRefetching && 'refetch-body', steady && 'turn-body', blurred && 'is-turning')} onPointerDown={selection ? startDrag : undefined}>
            {isLoading ? (
              <TableBodySkeleton columns={allColumns} rows={skeletonRows} />
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={colCount} className="bg-card px-2 py-7 text-center">
                  <div className="mx-auto flex max-w-xs flex-col items-center gap-1.5 text-muted-foreground">
                    <span className="flex size-12 items-center justify-center rounded-2xl bg-muted text-primary-text">
                      <Inbox className="size-5" aria-hidden />
                    </span>
                    <span className="text-sm">{empty}</span>
                  </div>
                </td>
              </tr>
            ) : (
              shown.map(({ row, key, folded, expanded }, idx) => {
                const heading = groupBefore?.(row, idx);
                return (
                  <Fragment key={key}>
                    {heading ? <DataTableGroupRow group={heading} columns={allColumns} pinning={pinning} /> : null}
                    {folded ? null : (
                      <DataTableRow
                        row={row}
                        index={idx}
                        rowKey={key}
                        columns={allColumns}
                        pinning={pinning}
                        selected={selection ? selection.selected.has(key) : undefined}
                        pickable={selection ? selection.isSelectable?.(row) !== false : false}
                        onPress={canClick?.(row) === false ? undefined : onRowClick}
                        hintId={hintId}
                        expanded={expanded}
                        flush={expandedFlush}
                        widths={holding?.widths}
                        width={holding?.width}
                      />
                    )}
                  </Fragment>
                );
              })
            )}
          </tbody>
          {footer && !isLoading && rows.length ? <DataTableFooter columns={allColumns} values={footer} pinning={pinning} className={cn(steady && 'turn-body', blurred && 'is-turning')} /> : null}
        </table>
      </div>
    </div>
  );
}
