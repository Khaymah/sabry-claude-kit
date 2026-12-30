import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.mjs';
import { cn } from '@/lib/utils';
import { SummaryCells } from './DataTableCells';
import { leadCount } from './tableCells';
import type { DataTableColumn, DataTableGroup, Pinning } from './tableTypes';

export function DataTableGroupRow<T>({ group, columns, pinning }: { group: DataTableGroup; columns: Array<DataTableColumn<T>>; pinning: Pinning<T> }) {
  const { totals } = group;
  const span = totals ? leadCount(columns.map((c) => c.id)) + 1 : Math.max(1, columns.length);
  const inside = totals ? columns.slice(0, span).filter((c) => totals[c.id] !== undefined) : [];
  const name = (
    <>
      {group.label}
      {group.count === undefined ? null : <bdi className="font-normal tabular-nums text-muted-foreground">{group.count}</bdi>}
      {inside.map((c) => <span key={c.id} className="font-normal text-muted-foreground">{totals![c.id]}</span>)}
    </>
  );
  return (
    <tr className="group-row" data-group={group.key}>
      <th scope="rowgroup" colSpan={span} className={cn('px-2.5 text-start text-xs font-semibold text-strong', group.onToggle ? 'py-0.5' : 'py-1.5', totals && columns.slice(0, span).every((c) => c.pin === 'start') && 'pin-start')}>
        {group.onToggle ? (
          <button type="button" aria-expanded={!group.folded} onClick={group.onToggle} className="sticky start-2.5 inline-flex min-h-6 cursor-pointer items-center gap-1.5 rounded">
            <ChevronDown className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', group.folded && '-rotate-90 rtl:rotate-90')} aria-hidden />
            {name}
          </button>
        ) : (
          <span className="sticky start-2.5 inline-flex items-center gap-1.5">{name}</span>
        )}
      </th>
      {totals ? <SummaryCells columns={columns.slice(span)} values={totals} pinning={pinning} className="font-medium text-foreground" /> : null}
    </tr>
  );
}
