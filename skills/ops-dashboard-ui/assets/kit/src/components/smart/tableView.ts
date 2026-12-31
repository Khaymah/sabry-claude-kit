import { useState } from 'react';
import { readSaved, writeSaved } from '@/lib/userStorage';
import type { Condition } from './conditions.ts';
import type { Pin } from './tableColumns';
import type { Fold } from './tableGroups';
import { keepView } from './tableSort';

export interface TableView {
  order: string[];
  hidden: string[];
  sort: { id: string; dir: 'ASC' | 'DESC' } | null;
  group: string;
  limit: number;
  pins: Record<string, Pin>;
  folds: Record<string, Fold>;
  totals: boolean;
}

export interface TableQuery {
  page: number;
  limit: number;
  search: string;
  sort: TableView['sort'];
  group: string | null;
  conditions?: Condition[];
}

export interface Bucket {
  rank: number;
  label: string;
  id?: string;
}

export const LIMITS = [25, 50, 100, 250, 500];

export function useTableView(table: string, base: TableView) {
  const name = `table.${table}`;
  const [view, setView] = useState(() => {
    const saved = readSaved<TableView>(name);
    try {
      return saved ? keepView(saved, base, LIMITS) : base;
    } catch {
      return base;
    }
  });
  const change = (next: Partial<TableView>) => {
    const merged = { ...view, ...next };
    setView(merged);
    writeSaved(name, { ...merged, sort: undefined });
  };
  const reset = () => {
    setView(base);
    writeSaved(name, null);
  };
  return { view, change, reset };
}
