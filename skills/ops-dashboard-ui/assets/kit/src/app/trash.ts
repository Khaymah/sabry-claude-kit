import { createStore, newId } from '@/lib/store';
import { me } from './directory';

export interface TrashItem {
  id: string;
  kind: string;
  name: string;
  note?: string;
  at: number;
  by: string;
  data: unknown;
}

export const KEEP_DAYS = 30;
const store = createStore<{ items: TrashItem[] }>({ items: [] }, { name: 'trash' });
const restorers = new Map<string, (data: never) => void>();

export const useTrash = () => store.use().items;
export const daysLeft = (item: TrashItem, now: number) => KEEP_DAYS - Math.floor((now - item.at) / 86_400_000);
export const whenRestored = <T>(kind: string, fn: (data: T) => void) => void restorers.set(kind, fn as (data: never) => void);

export function moveToTrash(kind: string, things: Array<{ name: string; note?: string; data: unknown }>): () => void {
  const items = things.map((x) => ({ ...x, id: newId('t'), kind, at: Date.now(), by: me().id }));
  store.set((s) => ({ items: [...items, ...s.items] }));
  return () => restoreItems(items.map((x) => x.id));
}

export function restoreItems(ids: string[]) {
  const back = store.get().items.filter((x) => ids.includes(x.id));
  dropItems(ids);
  back.forEach((x) => restorers.get(x.kind)?.(x.data as never));
}

export const dropItems = (ids: string[]) => store.set((s) => ({ items: s.items.filter((x) => !ids.includes(x.id)) }));
export const seedTrash = (items: TrashItem[]) => store.set((s) => ({ items: [...s.items, ...items] }));
