import type { ReactNode } from 'react';

export interface TotalColumn<T> {
  id: string;
  value: (row: T) => string | number | null;
  total?: 'sum' | 'count' | ((rows: T[]) => ReactNode);
  formatTotal?: (value: number) => ReactNode;
}

export function totalsOf<T>(columns: Array<TotalColumn<T>>, rows: T[], format: (value: number) => ReactNode): Record<string, ReactNode> {
  const totals: Record<string, ReactNode> = {};
  for (const column of columns) {
    const { total } = column;
    if (!total) continue;
    if (typeof total === 'function') {
      totals[column.id] = total(rows);
      continue;
    }
    const values = rows.map(column.value);
    const value = total === 'sum'
      ? values.reduce<number>((sum, x) => (typeof x === 'number' && Number.isFinite(x) ? sum + x : sum), 0)
      : values.filter((x) => x !== null && x !== '').length;
    totals[column.id] = (column.formatTotal ?? format)(value);
  }
  return totals;
}
