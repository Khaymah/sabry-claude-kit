import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepView } from './tableSort.ts';

const base = { order: ['name', 'phone', 'stage'], hidden: ['stage'], sort: null, group: 'none', limit: 25, pins: {}, folds: {}, totals: true };
const keep = (saved: Parameters<typeof keepView>[0]) => keepView(saved, base, [25, 50, 100]);

test('a saved order survives, unknown and repeated columns do not', () => {
  assert.deepEqual(keep({ order: ['stage', 'gone', 'name', 'stage'], hidden: ['gone', 'phone'] }), { ...base, order: ['stage', 'name', 'phone'], hidden: ['phone'] });
});

test('a page size that is not offered falls back', () => {
  assert.equal(keep({ limit: 10_000 }).limit, 25);
  assert.equal(keep({ limit: 100 }).limit, 100);
});

test('a view saved before pins, folding and totals still loads', () => {
  const old = keep({ order: ['stage', 'name', 'phone'], hidden: [], sort: null, group: 'stage', limit: 50 });
  assert.deepEqual([old.pins, old.folds, old.totals, old.group, old.limit], [{}, {}, true, 'stage', 50]);
});

test('pins and folds that make no sense are dropped', () => {
  const view = keep({ pins: { phone: 'end', gone: 'start', name: 'middle' as 'end' }, folds: { stage: { all: true, except: [] }, bad: null as unknown as { all: boolean; except: string[] } }, totals: false });
  assert.deepEqual(view.pins, { phone: 'end' });
  assert.deepEqual(view.folds, { stage: { all: true, except: [] } });
  assert.equal(view.totals, false);
});

test('applying the same saved view again changes nothing', () => {
  const once = keep({ order: ['phone'], limit: 50 });
  assert.deepEqual(keep(once), once);
});
