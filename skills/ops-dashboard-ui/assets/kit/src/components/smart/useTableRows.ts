import { foldText } from './foldText';
import type { SmartColumn, GroupDef, RemoteTable, SmartTableProps } from './SmartTable';
import { byGroup, membersOf, pageOf } from './tableModel';
import { compare } from './tableSort';
import type { Bucket, TableView } from './tableView';

export function searchOf<T>(columns: Array<SmartColumn<T>>, query: string): (row: T) => boolean {
  const needle = foldText(query);
  if (!needle) return () => true;
  return (row) => foldText(columns.map((c) => c.text?.(row) ?? c.value(row)).filter((x) => typeof x === 'string').join(' ')).includes(needle);
}

export interface TableRowsAsked<T> {
  rows: T[];
  columns: Array<SmartColumn<T>>;
  keeps: (row: T) => boolean;
  group?: GroupDef<T>;
  top?: SmartTableProps<T>['top'];
  active: TableView['sort'];
  remote?: RemoteTable<T>;
  view: TableView;
  page: number;
}

export function useTableRows<T>({ rows, columns, keeps, group, top, active, remote, view, page }: TableRowsAsked<T>) {
  const by = active ? columns.find((c) => c.id === active.id) : undefined;
  const bucket = (row: T): Bucket => (group ? (top?.is(row) ? { rank: -1, label: top.label } : group.of(row)) : { rank: 0, label: '' });
  const placed = rows.map((row) => ({ row, bucket: bucket(row) }));
  const sorted = remote
    ? placed
    : placed
        .filter(({ row }) => keeps(row))
        .sort((a, b) => byGroup(a.bucket, b.bucket) || (by && active ? compare(by.value(a.row), by.value(b.row), active.dir) : 0));
  const total = remote ? remote.total : sorted.length;
  const fold = group ? view.folds[group.id] : undefined;
  const paged = pageOf(sorted, { grouped: Boolean(group), fold, page, limit: view.limit, server: remote ? { total, hasNext: remote.cursor?.hasNext } : undefined });
  const members = group && !remote ? membersOf(sorted) : new Map<string, T[]>();
  return { sorted, total, fold, members, ...paged };
}
