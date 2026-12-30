export interface DragRow {
  key: string;
  pick: boolean;
}

export function dragSelected(rows: DragRow[], before: ReadonlySet<string>, from: string, to: string): Set<string> {
  const next = new Set(before);
  const start = rows.findIndex((row) => row.key === from);
  const end = rows.findIndex((row) => row.key === to);
  if (start < 0 || end < 0) return next;
  const select = !before.has(from);
  for (const row of rows.slice(Math.min(start, end), Math.max(start, end) + 1)) {
    if (!row.pick) continue;
    if (select) next.add(row.key);
    else next.delete(row.key);
  }
  return next;
}

const ZONE = 40;
const MOST = 16;

export function edgeStep(y: number, top: number, bottom: number): number {
  if (y < top + ZONE) return -Math.ceil(MOST * Math.min(1, (top + ZONE - y) / ZONE));
  if (y > bottom - ZONE) return Math.ceil(MOST * Math.min(1, (y - bottom + ZONE) / ZONE));
  return 0;
}
