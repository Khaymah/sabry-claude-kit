import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftFor } from './conditions.ts';
import { claim, countState, draftOnOpen, firstClaim, judgeDraft, keptSelection, liveSearch, release, writeSearch } from './rules.ts';

const kindOf = (id: string) => (id === 'amount' ? ('number' as const) : undefined);

test('applying keeps only the selected rows that still match; a server list keeps none', () => {
  const selected = new Set(['1', '2', '3']);
  const browser = keptSelection(selected, ['1', '2', '3', '4'], (x) => x, (x) => x === '2' || x === '4', false);
  assert.deepEqual([[...browser.kept], browser.dropped], [['2'], 2]);
  const server = keptSelection(selected, ['1'], (x) => x, () => true, true);
  assert.deepEqual([server.kept.size, server.dropped], [0, 3]);
});

test('only an unapplied change makes a draft wait, and only that draft outlives closing', () => {
  const applied = [{ column: 'amount', op: 'gte' as const, value: 5 }];
  const same = judgeDraft([{ ...draftFor(1, 'amount', 'number'), op: 'gte', from: '5' }], applied, kindOf);
  assert.equal(same.dirty, false);
  assert.equal(draftOnOpen(same.list, same), null);
  const unfinished = judgeDraft([draftFor(1, 'amount', 'number')], applied, kindOf);
  assert.deepEqual([unfinished.dirty, unfinished.ready, unfinished.problemAt], [true, null, 0]);
  assert.equal(draftOnOpen(unfinished.list, unfinished), unfinished.list);
  assert.deepEqual(judgeDraft(null, applied, kindOf).list.map((d) => d.from), ['5']);
});

test('the first claimant carries the conditions until it leaves', () => {
  const ids = claim(claim([], 'a'), 'b');
  assert.equal(firstClaim(ids), 'a');
  assert.equal(firstClaim(release(ids, 'a')), 'b');
});

test('the address keeps the other parameters, and a hash router keeps its own', () => {
  assert.equal(writeSearch('?team=b', 'where.t', 'x').toString(), 'team=b&where.t=x');
  assert.equal(writeSearch('?team=b&where.t=x', 'where.t', '').toString(), 'team=b');
  assert.equal(liveSearch('#/list?a=1', '?z=9'), '?a=1');
  assert.equal(liveSearch('#/list', '?z=9'), '');
  assert.equal(liveSearch('#top', '?z=9'), '?z=9');
});

test('a count that failed is told apart from one still coming', () => {
  assert.deepEqual(countState({ asked: 'q', count: null }, 'q'), { count: null, failed: true });
  assert.deepEqual(countState({ asked: 'old', count: null }, 'q'), { count: null, failed: false });
  assert.deepEqual(countState({ asked: 'q', count: 0 }, 'q'), { count: 0, failed: false });
});
