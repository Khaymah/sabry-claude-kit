import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, moved } from './tableSort.ts';

test('empty values stay last in both directions', () => {
  const rows = [null, 3, 1, null, 2];
  assert.deepEqual([...rows].sort((a, b) => compare(a, b, 'ASC')), [1, 2, 3, null, null]);
  assert.deepEqual([...rows].sort((a, b) => compare(a, b, 'DESC')), [3, 2, 1, null, null]);
});

test('paging over equal values repeats and skips nothing', () => {
  const rows = Array.from({ length: 103 }, (_, id) => ({ id, value: id % 4 === 0 ? null : id % 3 }));
  for (const dir of ['ASC', 'DESC'] as const) {
    const seen: number[] = [];
    for (let page = 0; page < 5; page += 1) {
      const sorted = [...rows].sort((a, b) => compare(a.value, b.value, dir));
      seen.push(...sorted.slice(page * 25, (page + 1) * 25).map((r) => r.id));
    }
    assert.equal(new Set(seen).size, 103);
    assert.equal(seen.length, 103);
  }
});

test('moving a column keeps every column once', () => {
  assert.deepEqual(moved(['a', 'b', 'c', 'd'], 3, 0), ['d', 'a', 'b', 'c']);
  assert.deepEqual(moved(['a', 'b', 'c', 'd'], 0, 2), ['b', 'c', 'a', 'd']);
});
