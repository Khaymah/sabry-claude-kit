import { createStore } from '@/lib/store';

const store = createStore<{ counts: Record<string, number> }>({ counts: {} });

export const useBadges = () => store.use().counts;
export const setBadge = (page: string, count: number) => {
  if (store.get().counts[page] !== count) store.set((s) => ({ counts: { ...s.counts, [page]: count } }));
};
