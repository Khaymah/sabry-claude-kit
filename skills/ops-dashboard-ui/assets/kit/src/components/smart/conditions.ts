import { parseNumber } from '../../lib/parseNumber.ts';
import { foldText } from './foldText.ts';

export const OPERATORS = {
  choice: ['any', 'none'],
  text: ['contains', 'lacks', 'is', 'empty'],
  number: ['eq', 'gte', 'lte', 'between'],
  date: ['on', 'before', 'after', 'between', 'last'],
} as const;

export type ConditionKind = keyof typeof OPERATORS;
export type Operator = (typeof OPERATORS)[ConditionKind][number];

export interface Condition {
  column: string;
  op: Operator;
  value: string | number | string[] | [number, number] | [string, string] | null;
}

export interface ChoiceOption {
  value: string;
  label: string;
  count?: number;
}

export type ColumnFilter<T> = { label?: string } & (
  | { kind: 'choice'; options: ChoiceOption[]; of?: (row: T) => string | string[] | null }
  | { kind: 'text'; of?: (row: T) => string | null }
  | { kind: 'number'; of?: (row: T) => number | string | null }
  | { kind: 'date'; of?: (row: T) => string | number | Date | null }
);

export interface Filtered<T> {
  id: string;
  filter?: ColumnFilter<T>;
  value: (row: T) => string | number | null;
  text?: (row: T) => string;
}

export interface Draft {
  key: number;
  column: string;
  op: Operator;
  values: string[];
  from: string;
  to: string;
}

export type Problem = 'value' | 'number' | 'days' | 'range';

const MAX_DAYS = 36_500;

export const operatorsOf = (kind: ConditionKind): readonly Operator[] => OPERATORS[kind];

export const draftFor = (key: number, column: string, kind: ConditionKind): Draft => ({ key, column, op: OPERATORS[kind][0], values: [], from: '', to: '' });

export function draftOf(key: number, { column, op, value }: Condition): Draft {
  const list = Array.isArray(value);
  const choice = op === 'any' || op === 'none';
  return {
    key,
    column,
    op,
    values: choice && list ? value.map(String) : [],
    from: choice || value === null ? '' : list ? String(value[0]) : String(value),
    to: !choice && list ? String(value[1]) : '',
  };
}

export function isDay(value: string): boolean {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!parts) return false;
  const [year, month, day] = parts.slice(1).map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1000 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function readDraft(kind: ConditionKind, { column, op, values, from, to }: Draft): Condition | Problem {
  const make = (value: Condition['value']): Condition => ({ column, op, value });
  if (!(OPERATORS[kind] as readonly Operator[]).includes(op)) return 'value';
  if (op === 'empty') return make(null);
  if (kind === 'choice') return values.length ? make(values) : 'value';
  if (!from.trim() || (op === 'between' && !to.trim())) return 'value';
  if (kind === 'text') return foldText(from) ? make(from.trim()) : 'value';
  if (op === 'last') {
    const days = parseNumber(from);
    return days !== null && Number.isInteger(days) && days >= 1 && days <= MAX_DAYS ? make(days) : 'days';
  }
  if (kind === 'number') {
    const low = parseNumber(from);
    if (low === null) return 'number';
    if (op !== 'between') return make(low);
    const high = parseNumber(to);
    if (high === null) return 'number';
    return low > high ? 'range' : make([low, high]);
  }
  if (!isDay(from) || (op === 'between' && !isDay(to))) return 'value';
  if (op !== 'between') return make(from);
  return from > to ? 'range' : make([from, to]);
}

const two = (n: number) => String(n).padStart(2, '0');

export function dayOf(value: string | number | Date): string {
  if (typeof value === 'string' && isDay(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function daysBack(now: number, days: number): [string, string] {
  const from = new Date(now);
  from.setHours(12, 0, 0, 0);
  from.setDate(from.getDate() - (days - 1));
  return [dayOf(from), dayOf(now)];
}

function testerOf<T>(column: Filtered<T>, filter: ColumnFilter<T>, { op, value }: Condition, now: number): (row: T) => boolean {
  if (filter.kind === 'choice') {
    const wanted = new Set(value as string[]);
    return (row) => {
      const own = filter.of ? filter.of(row) : column.value(row);
      const has = (Array.isArray(own) ? own : [own]).some((x) => x !== null && wanted.has(String(x)));
      return op === 'any' ? has : !has;
    };
  }
  if (filter.kind === 'text') {
    const needle = op === 'empty' ? '' : foldText(value as string);
    return (row) => {
      const shown = column.value(row);
      const own = foldText(String((filter.of ? filter.of(row) : (column.text?.(row) ?? shown)) ?? ''));
      if (op === 'empty') return own === '';
      if (op === 'is') return own === needle || (!filter.of && typeof shown === 'string' && foldText(shown) === needle && own.includes(needle));
      return own.includes(needle) === (op === 'contains');
    };
  }
  if (filter.kind === 'number') {
    const [low, high] = Array.isArray(value) ? (value as [number, number]) : [value as number, value as number];
    return (row) => {
      const raw = filter.of ? filter.of(row) : column.value(row);
      const own = typeof raw === 'string' ? parseNumber(raw) : raw;
      if (typeof own !== 'number') return false;
      return op === 'gte' ? own >= low : op === 'lte' ? own <= low : own >= low && own <= high;
    };
  }
  const [from, to] = op === 'last' ? daysBack(now, value as number) : Array.isArray(value) ? (value as [string, string]) : [value as string, value as string];
  return (row) => {
    const own = filter.of ? filter.of(row) : column.value(row);
    const day = own === null || own === '' ? '' : dayOf(own);
    if (!day) return false;
    return op === 'before' ? day < from : op === 'after' ? day > from : day >= from && day <= to;
  };
}

export function matcherOf<T>(columns: Array<Filtered<T>>, conditions: Condition[], now: number): (row: T) => boolean {
  const tests = conditions.flatMap((condition) => {
    const column = columns.find((c) => c.id === condition.column);
    return column?.filter ? [testerOf(column, column.filter, condition, now)] : [];
  });
  return (row) => tests.every((test) => test(row));
}

export function writeConditions(conditions: Condition[]): string {
  return conditions.length ? JSON.stringify(conditions.map((c) => (c.value === null ? [c.column, c.op] : [c.column, c.op, c.value]))) : '';
}

function revive<T>(columns: Array<Filtered<T>>, entry: unknown): Condition | null {
  if (!Array.isArray(entry) || entry.length < 2 || entry.length > 3) return null;
  const [column, op, value] = entry as [unknown, unknown, unknown];
  const filter = columns.find((c) => c.id === column)?.filter;
  if (!filter || !(OPERATORS[filter.kind] as readonly unknown[]).includes(op)) return null;
  const parts = Array.isArray(value) ? value : value === undefined ? [] : [value];
  if (!parts.every((x) => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x)))) return null;
  const listed = filter.kind === 'choice' || op === 'between';
  if (listed !== Array.isArray(value) || (op === 'between' && parts.length !== 2)) return null;
  const [from = '', to = ''] = parts.map(String);
  const read = readDraft(filter.kind, { key: 0, column: column as string, op: op as Operator, values: filter.kind === 'choice' ? parts.map(String) : [], from, to });
  return typeof read === 'string' ? null : read;
}

export function readConditions<T>(columns: Array<Filtered<T>>, raw: string): { conditions: Condition[]; dropped: boolean } {
  if (!raw) return { conditions: [], dropped: false };
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return { conditions: [], dropped: true };
  }
  if (!Array.isArray(entries)) return { conditions: [], dropped: true };
  const conditions = entries.map((entry) => revive(columns, entry)).filter((c): c is Condition => c !== null);
  return { conditions, dropped: conditions.length !== entries.length };
}
