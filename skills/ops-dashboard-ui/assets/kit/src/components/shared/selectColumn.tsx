import { Skeleton } from '@/components/skeleton';
import { SelectCheckbox } from './SelectCheckbox';
import type { DataTableColumn, DataTableSelection } from './tableTypes';

export function selectColumn<T>(
  rows: Array<{ row: T; key: string }>,
  keyOf: (row: T, index: number) => string,
  selection: DataTableSelection<T>,
  allLabel: string,
  rowLabel: string,
): DataTableColumn<T> {
  const selectable = rows.flatMap(({ row, key }) => (selection.isSelectable?.(row) === false ? [] : [key]));
  const picked = selectable.filter((key) => selection.selected.has(key)).length;
  const toggleAll = () => {
    const next = new Set(selection.selected);
    if (picked === selectable.length) selectable.forEach((key) => next.delete(key));
    else selectable.forEach((key) => next.add(key));
    selection.onChange(next);
  };
  return {
    id: '__select',
    pin: 'start',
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
          label={selection.label?.(row) ?? rowLabel}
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
