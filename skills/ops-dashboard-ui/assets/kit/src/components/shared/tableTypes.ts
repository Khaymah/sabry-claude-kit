import type { CSSProperties, ReactNode } from 'react';

export interface DataTableColumn<T> {
  id: string;
  header: ReactNode;
  headerClassName?: string;
  cellClassName?: string;
  skeleton?: ReactNode;
  sortKey?: string;
  pin?: 'start' | 'end';
  movable?: boolean;
  cell: (row: T, rowIndex: number) => ReactNode;
}

export interface DataTableGroup {
  key?: string;
  label: string;
  count?: number;
  folded?: boolean;
  onToggle?: () => void;
  totals?: Record<string, ReactNode>;
}

export interface DataTableSelection<T> {
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  isSelectable?: (row: T) => boolean;
  label?: (row: T) => string;
}

export interface Pinning<T> {
  classOf: (column: DataTableColumn<T>) => string | undefined;
  styleOf: (column: DataTableColumn<T>) => CSSProperties | undefined;
}
