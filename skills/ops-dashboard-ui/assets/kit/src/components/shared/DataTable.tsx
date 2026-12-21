import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { SelectCheckbox } from './SelectCheckbox';
import { Skeleton } from '@/components/skeleton';
import { useTranslation } from 'react-i18next';
import Inbox from 'lucide-react/dist/esm/icons/inbox.mjs';
import { cn } from '@/lib/utils';
import { RefetchBar, TableBodySkeleton } from '@/components/skeleton';

export interface DataTableColumn<T> {
  id: string;
  header: ReactNode;
  headerClassName?: string;
  cellClassName?: string;
  skeleton?: ReactNode;
  sortKey?: string;
  cell: (row: T, rowIndex: number) => ReactNode;
}

export interface DataTableProps<T> {
  columns: Array<DataTableColumn<T>>;
  rows: T[];
  isLoading?: boolean;
  isRefetching?: boolean;
  skeletonRows?: number;
  emptyText?: string;
  minWidthClassName?: string;
  getRowKey?: (row: T, index: number) => string;
  onRowClick?: (row: T, index: number) => void;
  renderExpanded?: (row: T, index: number) => ReactNode;
  sortKey?: string;
  sortDir?: 'ASC' | 'DESC';
  onSort?: (sortKey: string) => void;
  containerClassName?: string;
  tableWrapperClassName?: string;
  selection?: DataTableSelection<T>;
}

export interface DataTableSelection<T> {
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  isSelectable?: (row: T) => boolean;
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
  renderExpanded,
  sortKey,
  sortDir,
  onSort,
  containerClassName,
  tableWrapperClassName = 'w-full overflow-auto',
  selection,
}: DataTableProps<T>) {
  const { t } = useTranslation();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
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
  const allColumns = selection ? [selectColumn(rows, keyOf, selection, t('dataTable.selectAll'), t('dataTable.selectRow')), ...columns] : columns;
  const colCount = Math.max(1, allColumns.length);
  const empty = emptyText ?? t('dataTable.noData');

  return (
    <div className={cn('relative w-full data-table-container', containerClassName)} aria-busy={isLoading || isRefetching}>
      <RefetchBar active={isRefetching} />
      <div ref={wrapperRef} data-table-wrapper className={cn(tableWrapperClassName)} style={reserved.height > 0 ? { minHeight: reserved.height } : undefined}>
        <table className={cn('w-full text-start text-sm border-collapse', minWidthClassName)}>
          <thead>
            <tr className="bg-muted text-muted-foreground">
              {allColumns.map((c) => {
                const isActive = c.sortKey && c.sortKey === sortKey;
                const isAsc = isActive && sortDir === 'ASC';
                const isDesc = isActive && sortDir === 'DESC';
                const clickable = c.sortKey && onSort;

                return (
                  <th
                    key={c.id}
                    className={cn(
                      'sticky top-0 z-10 bg-muted px-2.5 py-1.5 text-xs font-medium text-start whitespace-nowrap select-none',
                      clickable && 'cursor-pointer hover:bg-accent transition-colors',
                      c.headerClassName
                    )}
                    scope="col"
                    aria-sort={isAsc ? 'ascending' : isDesc ? 'descending' : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    onClick={() => {
                      if (clickable) onSort(c.sortKey!);
                    }}
                    onKeyDown={(event) => {
                      if (clickable && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        onSort(c.sortKey!);
                      }
                    }}
                  >
                    <div className="flex items-center gap-0.75 whitespace-nowrap">
                      {c.header}
                      {c.sortKey && (
                        <div className="flex flex-col ms-1">
                          <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className={cn("transition-opacity", isAsc ? "opacity-100 text-primary-text" : "opacity-40")}><path d="m18 15-6-6-6 6"/></svg>
                          <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className={cn("-mt-1 transition-opacity", isDesc ? "opacity-100 text-primary-text" : "opacity-40")}><path d="m6 9 6 6 6-6"/></svg>
                        </div>
                      )}
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody key={isLoading ? 'skeleton' : generation.count} className={cn(isRefetching && 'refetch-body')}>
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
              rows.map((row, idx) => {
                const key = keyOf(row, idx);
                const selected = selection?.selected.has(key) ?? false;
                const clickable = typeof onRowClick === 'function';
                const expanded = renderExpanded?.(row, idx);
                return (
                  <Fragment key={key}>
                  <tr
                    role={clickable ? 'button' : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    aria-selected={selection ? selected : undefined}
                    className={cn(
                      'bg-card text-text',
                      selected && '[&>td]:bg-primary-text/[0.07]',
                      clickable && 'cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50'
                    )}
                    onClick={(e) => {
                      if (!clickable) return;
                      if ((e.target as HTMLElement).closest('[data-prevent-row-click]')) return;
                      onRowClick(row, idx);
                    }}
                    onKeyDown={(e) => {
                      if (!clickable) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        if ((e.target as HTMLElement).closest('[data-prevent-row-click]')) return;
                        e.preventDefault();
                        onRowClick(row, idx);
                      }
                    }}
                  >
                    {allColumns.map((c) => (
                      <td 
                        key={c.id} 
                        className={cn(
                          'px-2.5 py-2 whitespace-nowrap text-start text-sm',
                          c.cellClassName
                        )}
                      >
                        {c.cell(row, idx)}
                      </td>
                    ))}
                  </tr>
                  {expanded ? (
                    <tr>
                      <td colSpan={colCount} className="bg-muted/40 px-2.5 py-2 text-start text-sm">
                        {expanded}
                      </td>
                    </tr>
                  ) : null}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function selectColumn<T>(
  rows: T[],
  keyOf: (row: T, index: number) => string,
  selection: DataTableSelection<T>,
  allLabel: string,
  rowLabel: string,
): DataTableColumn<T> {
  const selectable = rows.flatMap((row, index) => (selection.isSelectable?.(row) === false ? [] : [keyOf(row, index)]));
  const picked = selectable.filter((key) => selection.selected.has(key)).length;
  const toggleAll = () => {
    const next = new Set(selection.selected);
    if (picked === selectable.length) selectable.forEach((key) => next.delete(key));
    else selectable.forEach((key) => next.add(key));
    selection.onChange(next);
  };
  return {
    id: '__select',
    headerClassName: 'w-10 pe-0',
    cellClassName: 'w-10 pe-0',
    skeleton: <Skeleton className="size-4 rounded" />,
    header: (
      <SelectCheckbox
        label={allLabel}
        checked={selectable.length > 0 && picked === selectable.length}
        indeterminate={picked > 0 && picked < selectable.length}
        disabled={selectable.length === 0}
        onChange={toggleAll}
      />
    ),
    cell: (row, index) => {
      const key = keyOf(row, index);
      return (
        <SelectCheckbox
          label={rowLabel}
          checked={selection.selected.has(key)}
          disabled={selection.isSelectable?.(row) === false}
          onChange={() => {
            const next = new Set(selection.selected);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            selection.onChange(next);
          }}
        />
      );
    },
  };
}
