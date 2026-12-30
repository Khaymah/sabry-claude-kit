import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import type { DataTableColumn, Pinning } from './tableTypes';

export function SummaryCells<T>({ columns, values, pinning, className }: { columns: Array<DataTableColumn<T>>; values: Record<string, ReactNode>; pinning: Pinning<T>; className: string }) {
  return columns.map((c) => (
    <td key={c.id} data-under={c.id} className={cn('px-2.5 py-1.5 whitespace-nowrap text-start text-xs tabular-nums', className, c.cellClassName, pinning.classOf(c))} style={pinning.styleOf(c)}>{values[c.id]}</td>
  ));
}
