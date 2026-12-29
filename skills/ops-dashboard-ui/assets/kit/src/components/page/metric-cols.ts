const TILE_COLS: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-2',
  3: 'grid-cols-3',
  4: 'grid-cols-2 md:grid-cols-4',
  5: 'grid-cols-2 md:grid-cols-5 [&>*:last-child]:col-span-2 md:[&>*:last-child]:col-span-1',
  6: 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-6',
  7: 'grid-cols-2 md:grid-cols-4 xl:grid-cols-7 [&>*:last-child]:col-span-2 xl:[&>*:last-child]:col-span-1',
  8: 'grid-cols-2 md:grid-cols-4',
  9: 'grid-cols-2 sm:grid-cols-3 [&>*:last-child]:col-span-2 sm:[&>*:last-child]:col-span-1',
  10: 'grid-cols-2 md:grid-cols-5',
};

const CARD_COLS: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-1 md:grid-cols-2',
  3: 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3 md:[&>*:last-child]:col-span-2 xl:[&>*:last-child]:col-span-1',
  4: 'grid-cols-1 md:grid-cols-2 2xl:grid-cols-4',
};

export function metricCols(count: number, kind: 'tile' | 'card' = 'tile') {
  const map = kind === 'tile' ? TILE_COLS : CARD_COLS;
  const max = kind === 'tile' ? 10 : 4;
  return map[Math.min(Math.max(count, 1), max)]!;
}
