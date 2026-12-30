import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { DataTableGroup } from '@/components/shared';
import type { GroupDef, RemoteTable } from './SmartTable';
import { foldEvery, isFolded, toggleFold, type Fold } from './tableGroups';
import { groupKey, pageOfGroup, startsGroup } from './tableModel';
import type { useTableRows } from './useTableRows';
import type { TableView } from './tableView';

export interface GroupFoldsAsked<T> {
  region: RefObject<HTMLDivElement | null>;
  rowKey: (row: T) => string;
  group?: GroupDef<T>;
  list: ReturnType<typeof useTableRows<T>>;
  remote?: RemoteTable<T>;
  view: TableView;
  change: (next: Partial<TableView>) => void;
  setPage: Dispatch<SetStateAction<number>>;
}

export function useGroupFolds<T>({ region, rowKey, group, list, remote, view, change, setPage }: GroupFoldsAsked<T>) {
  const { sorted, shown, shut, fold, members } = list;
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (refocus.current === null) return;
    const head = [...(region.current?.querySelectorAll<HTMLElement>('[data-group]') ?? [])].find((x) => x.dataset.group === refocus.current);
    head?.querySelector('button')?.focus();
    refocus.current = null;
  });
  const buckets = new Map(shown.map((x) => [rowKey(x.row), x.bucket]));
  const foldedRow = (row: T) => Boolean(group) && isFolded(fold, groupKey(buckets.get(rowKey(row))!));
  const setFold = (next: Fold) => change({ folds: { ...view.folds, [group!.id]: next } });
  const folding = group ? { shut, server: Boolean(remote), toggle: () => { setFold(foldEvery(!shut)); if (!remote) setPage(1); } } : undefined;
  const heading = (i: number): DataTableGroup | null => {
    if (!group || !shown[i] || !startsGroup(shown, i)) return null;
    const { bucket } = shown[i]!;
    const key = groupKey(bucket);
    const onToggle = () => {
      const next = toggleFold(fold, key);
      setFold(next);
      if (remote) return;
      setPage(pageOfGroup(sorted, key, { grouped: true, fold: next, limit: view.limit }));
      refocus.current = key;
    };
    return { key, label: bucket.label, count: remote ? remote.groupTotals?.[key] : members.get(key)?.length, folded: isFolded(fold, key), onToggle };
  };
  return { foldedRow, folding, heading };
}
