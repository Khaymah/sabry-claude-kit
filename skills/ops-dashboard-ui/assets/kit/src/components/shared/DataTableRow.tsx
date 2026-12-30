import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { leadCount } from './tableCells';
import type { DataTableColumn, Pinning } from './tableTypes';

export interface DataTableRowProps<T> {
  row: T;
  index: number;
  rowKey: string;
  columns: Array<DataTableColumn<T>>;
  pinning: Pinning<T>;
  selected?: boolean;
  pickable?: boolean;
  onPress?: (row: T, index: number) => void;
  hintId: string;
  expanded?: ReactNode;
  flush: boolean;
  widths?: Record<string, number>;
  width?: number;
}

export function DataTableRow<T>({ row, index, rowKey, columns, pinning, selected, pickable, onPress, hintId, expanded, flush, widths, width }: DataTableRowProps<T>) {
  const lead = flush ? leadCount(columns.map((c) => c.id)) : 0;
  const start = columns.slice(0, lead).reduce((sum, c) => sum + (widths?.[c.id] ?? 0), 0);
  const press = (target: EventTarget) => {
    if (!onPress || (target as HTMLElement).closest('[data-prevent-row-click],a,button,input,select,textarea,label')) return false;
    onPress(row, index);
    return true;
  };
  return (
    <>
      <tr
        tabIndex={onPress ? 0 : undefined}
        aria-describedby={onPress ? hintId : undefined}
        aria-selected={selected}
        data-row={rowKey}
        data-pick={pickable ? '' : undefined}
        data-open={expanded ? '' : undefined}
        className={cn(
          'bg-card text-text',
          selected && 'row-selected',
          onPress && 'cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50'
        )}
        onClick={(e) => { press(e.target); }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ') && press(e.target)) e.preventDefault();
        }}
      >
        {columns.map((c) => (
          <td
            key={c.id}
            data-col={c.id}
            style={pinning.styleOf(c)}
            className={cn('px-2.5 py-2 whitespace-nowrap text-start text-sm', c.cellClassName, pinning.classOf(c))}
          >
            {c.cell(row, index)}
          </td>
        ))}
      </tr>
      {expanded ? (
        <tr className="expand-row">
          {lead ? <td colSpan={lead} data-flush /> : null}
          <td colSpan={Math.max(1, columns.length - lead)} data-flush={flush ? '' : undefined} className={cn('text-start text-sm', flush ? undefined : 'px-2.5 py-2')}>
            {flush ? <div className="sticky" style={{ insetInlineStart: start, maxWidth: width === undefined ? undefined : width - start }}>{expanded}</div> : expanded}
          </td>
        </tr>
      ) : null}
    </>
  );
}
