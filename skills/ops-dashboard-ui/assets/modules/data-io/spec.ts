import type { FieldKind } from '@/app/datasets';
import type { Cell } from '@/lib/csv';

export type Op = 'has' | 'in' | 'min' | 'max' | 'range' | 'last' | 'empty' | 'filled';
export interface Filter { id: string; col: string; op: Op; a: string; b: string; list: string[] }
export interface SpecColumn { id: string; label?: string }
export interface Spec { set: string; columns: SpecColumn[]; filters: Filter[]; format: 'xlsx' | 'csv' }

export const OPS: Record<FieldKind, Op[]> = { text: ['has', 'empty', 'filled'], pick: ['in', 'empty', 'filled'], number: ['range', 'min', 'max', 'empty', 'filled'], date: ['range', 'last', 'min', 'max', 'empty', 'filled'] };
export const arity = (op: Op) => (op === 'empty' || op === 'filled' ? 0 : op === 'range' ? 2 : 1);

const DAY = 86_400_000;
const edge = (value: string, kind: FieldKind, end: boolean) => (kind === 'date' ? new Date(`${value}T${end ? '23:59:59.999' : '00:00'}`).getTime() : Number(value));
const usable = (value: string, kind: FieldKind) => value.trim() !== '' && Number.isFinite(edge(value, kind, false));

export function filterReady(f: Filter, kind: FieldKind): boolean {
  if (!OPS[kind].includes(f.op)) return false;
  if (f.op === 'in') return f.list.length > 0;
  if (f.op === 'has') return f.a.trim() !== '';
  if (f.op === 'last') return Number.isInteger(Number(f.a)) && Number(f.a) > 0;
  if (f.op === 'range') return usable(f.a, kind) && usable(f.b, kind);
  return arity(f.op) === 0 || usable(f.a, kind);
}
export const reversed = (f: Filter, kind: FieldKind) => f.op === 'range' && filterReady(f, kind) && edge(f.a, kind, false) > edge(f.b, kind, false);

export function passes(value: Cell, f: Filter, kind: FieldKind, now: number): boolean {
  const none = value === null || value === undefined || value === '';
  if (f.op === 'empty') return none;
  if (none) return false;
  if (f.op === 'filled') return true;
  if (f.op === 'has') return String(value).toLowerCase().includes(f.a.trim().toLowerCase());
  if (f.op === 'in') return f.list.includes(String(value));
  const n = value instanceof Date ? value.getTime() : Number(value);
  if (f.op === 'last') return n >= now - Number(f.a) * DAY && n <= now;
  if (f.op === 'min') return n >= edge(f.a, kind, false);
  if (f.op === 'max') return n <= edge(f.a, kind, true);
  return n >= edge(f.a, kind, false) && n <= edge(f.b, kind, true);
}

export type Every = 'day' | 'week' | 'month';
export function nextRun(every: Every, time: string, now: number): number {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const at = new Date(now);
  at.setHours(hour, minute, 0, 0);
  if (every === 'day') {
    if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  } else if (every === 'week') {
    at.setDate(at.getDate() + ((7 - at.getDay()) % 7));
    if (at.getTime() <= now) at.setDate(at.getDate() + 7);
  } else {
    at.setDate(1);
    if (at.getTime() <= now) at.setMonth(at.getMonth() + 1);
  }
  return at.getTime();
}
