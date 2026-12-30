import { isFolded, type Fold } from './tableGroups.ts';
import type { Bucket } from './tableView.ts';

export interface Placed<T> {
  row: T;
  bucket: Bucket;
}

export const groupKey = (bucket: Bucket) => bucket.id ?? bucket.label;

export const byGroup = (a: Bucket, b: Bucket) => a.rank - b.rank || a.label.localeCompare(b.label) || groupKey(a).localeCompare(groupKey(b));

export const startsGroup = <T>(list: Array<Placed<T>>, i: number) => i === 0 || groupKey(list[i - 1]!.bucket) !== groupKey(list[i]!.bucket);

export function membersOf<T>(list: Array<Placed<T>>): Map<string, T[]> {
  const members = new Map<string, T[]>();
  for (const { row, bucket } of list) {
    const rows = members.get(groupKey(bucket));
    if (rows) rows.push(row);
    else members.set(groupKey(bucket), [row]);
  }
  return members;
}

export interface PageAsked {
  grouped: boolean;
  fold: Fold | undefined;
  page: number;
  limit: number;
  server?: { total: number; hasNext?: boolean };
}

export interface PageOf<T> {
  shown: Array<Placed<T>>;
  pages: number;
  current: number;
  shut: boolean;
  range?: { from: number; to: number };
}

export function pageOf<T>(list: Array<Placed<T>>, { grouped, fold, page, limit, server }: PageAsked): PageOf<T> {
  const folded = (item: Placed<T>) => grouped && isFolded(fold, groupKey(item.bucket));
  const shut = list.length > 0 && list.every(folded);
  if (server) {
    const pages = server.hasNext === undefined ? Math.max(1, Math.ceil(server.total / limit)) : page + (server.hasNext ? 1 : 0);
    return { shown: list, pages, current: Math.min(page, pages), shut };
  }
  const places: Array<{ item: Placed<T>; rows: number }> = [];
  list.forEach((item, i) => {
    if (folded(item) && !startsGroup(list, i)) places.at(-1)!.rows += 1;
    else places.push({ item, rows: 1 });
  });
  const pages = Math.max(1, Math.ceil(places.length / limit));
  const current = Math.min(page, pages);
  const here = places.slice((current - 1) * limit, current * limit);
  const rowsIn = (some: typeof places) => some.reduce((sum, place) => sum + place.rows, 0);
  const before = rowsIn(places.slice(0, (current - 1) * limit));
  const range = places.length < list.length ? { from: before + 1, to: before + rowsIn(here) } : undefined;
  return { shown: here.map((place) => place.item), pages, current, shut, range };
}

export function pageOfGroup<T>(list: Array<Placed<T>>, key: string, asked: Omit<PageAsked, 'page' | 'server'>): number {
  const { pages } = pageOf(list, { ...asked, page: 1 });
  for (let page = 1; page < pages; page += 1) {
    if (pageOf(list, { ...asked, page }).shown.some((item) => groupKey(item.bucket) === key)) return page;
  }
  return pages;
}

export function keptKeys(keys: ReadonlySet<string>, visible: ReadonlySet<string>): ReadonlySet<string> {
  return [...keys].every((key) => visible.has(key)) ? keys : new Set([...keys].filter((key) => visible.has(key)));
}

export const domKey = (key: string) => encodeURIComponent(key).replaceAll('%', '_');
