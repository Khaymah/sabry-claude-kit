import { createStore } from '../lib/store.ts';

export interface OpenSheet {
  key: number;
  kind: string;
  id: string;
  title: string;
  open: boolean;
}

const LEAVE_MS = 500;
const store = createStore<{ sheets: OpenSheet[] }>({ sheets: [] });
let last = 0;

export const useSheets = () => store.use().sheets;

export function openSheet(kind: string, id: string, title: string) {
  const top = store.get().sheets.filter((s) => s.open).at(-1);
  if (top?.kind === kind && top.id === id) return;
  store.set((s) => ({ sheets: [...s.sheets, { key: (last += 1), kind, id, title, open: true }] }));
}

export function closeSheet(key: number) {
  store.set((s) => ({ sheets: s.sheets.map((x) => (x.key >= key ? { ...x, open: false } : x)) }));
  window.setTimeout(() => store.set((s) => ({ sheets: s.sheets.filter((x) => x.open || x.key < key) })), LEAVE_MS);
}

export const closeAbove = (key: number) => {
  const next = store.get().sheets.find((s) => s.open && s.key > key);
  if (next) closeSheet(next.key);
};

export const closeAllSheets = () => {
  const first = store.get().sheets.find((s) => s.open);
  if (first) closeSheet(first.key);
};

export const swapSheet = (key: number, id: string, title: string) => store.set((s) => ({ sheets: s.sheets.map((x) => (x.key === key ? { ...x, id, title } : x)) }));
