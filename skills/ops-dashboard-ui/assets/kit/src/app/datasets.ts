import type { Cell } from '@/lib/csv';

export type FieldKind = 'text' | 'pick' | 'number' | 'date';

export interface DataColumn<T> { id: string; labelKey: string; of: (row: T) => Cell; kind?: FieldKind; groupKey?: string; off?: boolean }
export interface DataSet<T = never> { id: string; titleKey: string; whatKey: string; date: string; rows: () => T[]; columns: Array<DataColumn<T>> }

export interface ImportField { id: string; labelKey: string; required?: boolean; names: string[] }
export type ImportValues = Record<string, string>;
export interface ImportTarget {
  id: string;
  titleKey: string;
  whatKey: string;
  againKey: string;
  fields: ImportField[];
  sample: string[];
  places?: Array<{ id: string; titleKey: string; hintKey: string }>;
  check: (values: ImportValues) => string[];
  keyOf: (values: ImportValues) => string;
  twinOf: (values: ImportValues) => string | null;
  save: (values: ImportValues, how: { again: boolean; place: string; index: number }) => void;
}

export const defineSet = <T>(set: DataSet<T>) => set as unknown as DataSet;
