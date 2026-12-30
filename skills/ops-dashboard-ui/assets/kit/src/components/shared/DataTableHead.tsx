import type { PointerEvent as ReactPointerEvent } from 'react';
import { cn } from '@/lib/utils';
import type { DataTableColumn, Pinning } from './tableTypes';

export interface DataTableHeadProps<T> {
  columns: Array<DataTableColumn<T>>;
  pinning: Pinning<T>;
  widths?: Record<string, number>;
  sortKey?: string;
  sortDir?: 'ASC' | 'DESC';
  onSort?: (sortKey: string) => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLTableSectionElement>) => void;
}

export function DataTableHead<T>({ columns, pinning, widths, sortKey, sortDir, onSort, onPointerDown }: DataTableHeadProps<T>) {
  return (
    <thead onPointerDown={onPointerDown}>
      <tr className="bg-muted text-muted-foreground">
        {columns.map((c) => {
          const isActive = c.sortKey && c.sortKey === sortKey;
          const isAsc = isActive && sortDir === 'ASC';
          const isDesc = isActive && sortDir === 'DESC';
          const clickable = c.sortKey && onSort;
          const style = pinning.styleOf(c);

          return (
            <th
              key={c.id}
              className={cn(
                'sticky top-0 z-10 bg-muted px-2.5 py-1.5 text-xs font-medium text-start whitespace-nowrap select-none',
                clickable && 'cursor-pointer hover:bg-accent transition-colors',
                c.movable && onPointerDown && 'cursor-grab active:cursor-grabbing',
                c.headerClassName,
                pinning.classOf(c)
              )}
              scope="col"
              data-col={c.id}
              style={widths?.[c.id] || style ? { minWidth: widths?.[c.id], ...style } : undefined}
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
  );
}
