import type { TableView } from './tableView';

export function compare(a: string | number | null, b: string | number | null, dir: 'ASC' | 'DESC'): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const result = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true });
  return dir === 'ASC' ? result : -result;
}

export function nextSort(active: TableView['sort'], id: string, start: 'ASC' | 'DESC'): TableView['sort'] {
  if (active?.id !== id) return { id, dir: start };
  return active.dir === start ? { id, dir: start === 'ASC' ? 'DESC' : 'ASC' } : null;
}

export function moved<T>(order: T[], from: number, to: number): T[] {
  const next = [...order];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function keepView(saved: Partial<TableView>, base: TableView, limits: number[]): TableView {
  const known = (ids: string[]) => [...new Set(ids)].filter((id) => base.order.includes(id));
  const pins = Object.entries(saved.pins ?? base.pins).filter(([id, side]) => base.order.includes(id) && (side === 'start' || side === 'end'));
  const folds = Object.entries(saved.folds ?? base.folds).filter(([, fold]) => typeof fold?.all === 'boolean' && Array.isArray(fold.except));
  return {
    order: known([...(saved.order ?? []), ...base.order]),
    hidden: known(saved.hidden ?? base.hidden),
    sort: saved.sort ?? (saved.cleared ? null : base.sort),
    ...(saved.cleared === true ? { cleared: true } : {}),
    group: saved.group ?? base.group,
    limit: limits.includes(saved.limit ?? 0) ? saved.limit! : base.limit,
    pins: Object.fromEntries(pins),
    folds: Object.fromEntries(folds),
    totals: typeof saved.totals === 'boolean' ? saved.totals : base.totals,
  };
}
