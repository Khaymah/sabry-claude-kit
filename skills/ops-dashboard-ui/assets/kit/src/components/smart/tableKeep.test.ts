import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepView } from './tableSort.ts';

const base = { order: ['name', 'phone', 'stage'], hidden: ['stage'], sort: null, group: 'none', limit: 25 };
const keep = (saved: Parameters<typeof keepView>[0]) => keepView(saved, base, [25, 50, 100]);

test('a saved order survives, unknown and repeated columns do not', () => {
  assert.deepEqual(keep({ order: ['stage', 'gone', 'name', 'stage'], hidden: ['gone', 'phone'] }), { ...base, order: ['stage', 'name', 'phone'], hidden: ['phone'] });
});

test('a page size that is not offered falls back', () => {
  assert.equal(keep({ limit: 10_000 }).limit, 25);
  assert.equal(keep({ limit: 100 }).limit, 100);
});

test('applying the same saved view again changes nothing', () => {
  const once = keep({ order: ['phone'], limit: 50 });
  assert.deepEqual(keep(once), once);
});
