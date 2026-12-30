export interface CellChange {
  row: string;
  column: string;
  value: string;
}

export interface EditResult {
  ok: string[];
  failed: string[];
}

export interface RowMove {
  id: string;
  after: string | null;
  before: string | null;
}

export interface Written {
  row: string;
  column: string;
  from: string;
  to: string;
  prior?: number;
}

export interface Batch {
  seq: number;
  cells: Written[];
}

export function splitAnswer(ids: string[], answer: EditResult | null) {
  const ok = new Set(answer?.ok);
  const failed = new Set(answer?.failed);
  return {
    ok: ids.filter((id) => ok.has(id)),
    failed: ids.filter((id) => !ok.has(id) && failed.has(id)),
    unknown: ids.filter((id) => !ok.has(id) && !failed.has(id)),
  };
}

export const cellId = (row: string, column: string) => JSON.stringify([row, column]);

export function fillKeys(list: Array<{ key: string; group: string }>, from: string, to: string): string[] {
  const start = list.findIndex((x) => x.key === from);
  const end = list.findIndex((x) => x.key === to);
  if (start < 0 || end < 0) return [];
  const step = end < start ? -1 : 1;
  const keys: string[] = [];
  for (let i = start + step; i !== end + step && list[i]?.group === list[start]!.group; i += step) keys.push(list[i]!.key);
  return keys;
}

export interface FillAsked {
  keys: string[];
  column: string;
  value: string;
  current: (row: string) => string;
  can: (row: string) => boolean;
}

export function planFill({ keys, column, value, current, can }: FillAsked): { cells: Written[]; skipped: number } {
  const allowed = keys.filter(can);
  const cells = allowed.flatMap((row) => (current(row) === value ? [] : [{ row, column, from: current(row), to: value }]));
  return { cells, skipped: keys.length - allowed.length };
}

export function undoCells(batch: Batch, saved: ReadonlySet<string>, current: (cell: Written) => string, writers: ReadonlyMap<string, number>): Written[] {
  return batch.cells
    .filter((cell) => saved.has(cell.row) && writers.get(cellId(cell.row, cell.column)) === batch.seq && current(cell) === cell.to)
    .map(({ row, column, from, to }) => ({ row, column, from: to, to: from }));
}

export function rebase(batches: ReadonlyMap<number, Batch>, failed: Written[]): Map<number, Batch> {
  const next = new Map(batches);
  for (const lost of failed) {
    for (const [seq, batch] of next) {
      const cells = batch.cells.map((cell) => (cell.row === lost.row && cell.column === lost.column && cell.from === lost.to && cell.prior !== undefined && batches.get(cell.prior)?.cells.includes(lost) ? { ...cell, from: lost.from, prior: lost.prior } : cell));
      next.set(seq, { seq, cells });
    }
  }
  return next;
}

export function forget(batches: ReadonlyMap<number, Batch>, seq: number, unconfirmed: Written[]): Map<number, Batch> {
  const builtOn = (cell: Written) => cell.prior === seq && unconfirmed.some((x) => x.row === cell.row && x.column === cell.column);
  return new Map([...batches].map(([at, batch]) => [at, { seq: at, cells: batch.cells.filter((cell) => !builtOn(cell)) }]));
}

export function moveKey(keys: string[], key: string, to: number): string[] {
  const rest = keys.filter((x) => x !== key);
  rest.splice(Math.max(0, Math.min(to, rest.length)), 0, key);
  return rest;
}

export function moveOf(keys: string[], id: string): RowMove {
  const at = keys.indexOf(id);
  return { id, after: keys[at - 1] ?? null, before: keys[at + 1] ?? null };
}

export function placeBy(keys: string[], { id, after, before }: RowMove): string[] {
  const rest = keys.filter((x) => x !== id);
  const behind = after === null ? -1 : rest.indexOf(after);
  const ahead = before === null ? -1 : rest.indexOf(before);
  if (behind >= 0) return moveKey(keys, id, behind + 1);
  if (ahead >= 0) return moveKey(keys, id, ahead);
  return keys;
}

export function inOrder<T>(rows: T[], rowKey: (row: T) => string, order: string[] | null): T[] {
  if (!order) return rows;
  const left = new Map(rows.map((row) => [rowKey(row), row]));
  const first = order.flatMap((key) => {
    const row = left.get(key);
    left.delete(key);
    return row === undefined ? [] : [row];
  });
  return [...first, ...left.values()];
}

export const dropStale = (start: string[], now: string[], blocked: boolean) => blocked || start.length !== now.length || start.some((key, i) => key !== now[i]);

export function canReturn({ id, after, before }: RowMove, present: ReadonlySet<string>): boolean {
  return present.has(id) && [after, before].some((key) => key !== null && present.has(key));
}

export interface Hold<I> {
  sig: string;
  keys: string[];
  items: ReadonlyMap<string, I>;
}

export function applyHold<T, I extends { row: T }>(normal: I[], hold: Hold<I> | null, all: T[], rowKey: (row: T) => string, groupOrder: (a: I, b: I) => number = () => 0): I[] {
  if (!hold) return normal;
  const present = new Map(all.map((row) => [rowKey(row), row]));
  const out = hold.keys.flatMap((key): I[] => {
    const row = present.get(key);
    return row === undefined ? [] : [{ ...hold.items.get(key)!, row }];
  });
  const at = (item: I) => out.findIndex((x) => rowKey(x.row) === rowKey(item.row));
  normal.forEach((item, i) => {
    if (hold.items.has(rowKey(item.row))) return;
    const peer = (x: I) => groupOrder(x, item) === 0;
    const above = normal.slice(0, i).reverse().find((x) => peer(x) && at(x) >= 0 && peer(out[at(x)]!));
    const next = out.findIndex((x) => groupOrder(x, item) >= 0);
    out.splice(above ? at(above) + 1 : next < 0 ? out.length : next, 0, item);
  });
  return out;
}

export function outOfPlace<I>(shown: I[], normal: I[], changed: string[], keyOf: (item: I) => string, order: (a: I, b: I) => number, groupOrder: (a: I, b: I) => number): boolean {
  const now = new Map(normal.map((item) => [keyOf(item), item]));
  const freshAt = (i: number) => (shown[i] === undefined ? undefined : now.get(keyOf(shown[i])));
  return changed.some((key) => {
    const at = shown.findIndex((item) => keyOf(item) === key);
    if (at < 0) return false;
    const item = now.get(key);
    if (item === undefined || groupOrder(item, shown[at]!) !== 0) return true;
    const above = freshAt(at - 1);
    const below = freshAt(at + 1);
    return (above !== undefined && order(above, item) > 0) || (below !== undefined && order(item, below) > 0);
  });
}
