import type { ReactNode } from 'react';
import { SummaryCells } from './DataTableCells';
import type { DataTableColumn, Pinning } from './tableTypes';

export function DataTableFooter<T>({ columns, values, pinning, className }: { columns: Array<DataTableColumn<T>>; values: Record<string, ReactNode>; pinning: Pinning<T>; className?: string }) {
  return (
    <tfoot className={className}>
      <tr>
        <SummaryCells columns={columns} values={values} pinning={pinning} className="font-semibold text-strong" />
      </tr>
    </tfoot>
  );
}
