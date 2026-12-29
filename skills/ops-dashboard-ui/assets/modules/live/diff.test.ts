import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDLE_MS, diff, holderOf, merge, type Editor } from './diff.ts';

const row = (id: string, v = 0) => ({ id, v });
const base = [row('a'), row('b'), row('c')];

test('only what changed travels, and it lands in the same place', () => {
  const next = [base[0]!, row('b', 1), base[2]!];
  const patch = diff(base, next);
  assert.deepEqual(patch, { put: [row('b', 1)], head: [], drop: [] });
  assert.deepEqual(merge(base, patch), next);
});

test('new rows keep their side and removed rows go', () => {
  const next = [row('n'), base[0]!, base[2]!, row('z')];
  assert.deepEqual(merge(base, diff(base, next)), next);
});

test('two people changing different rows at the same moment both survive', () => {
  const mine = [row('mine'), row('a', 1), base[1]!, base[2]!];
  const theirs = [row('theirs'), base[0]!, row('b', 2)];
  const result = merge(mine, diff(base, theirs)) as Array<{ id: string; v: number }>;
  assert.deepEqual(result.map((x) => `${x.id}${x.v}`).sort(), ['a1', 'b2', 'mine0', 'theirs0']);
});

test('the same patch twice changes nothing more', () => {
  const patch = diff(base, [row('n'), ...base]);
  assert.deepEqual(merge(merge(base, patch), patch), merge(base, patch));
});

test('plain values, empty lists and lists without ids travel whole', () => {
  assert.deepEqual(diff({ x: 1 }, { x: 2 }), { all: { x: 2 } });
  assert.deepEqual(diff([], [row('a')]), { all: [row('a')] });
  assert.deepEqual(diff(['a'], ['b']), { all: ['b'] });
  assert.deepEqual(merge(base, diff(base, [])), []);
});

test('the first to open holds the record until they leave or go idle', () => {
  const editor = (tab: string, since: number, touched: number): Editor => ({ tab, user: tab, edit: 'request:1', since, touched });
  const now = 1_000_000;
  assert.equal(holderOf([editor('b', 20, now), editor('a', 10, now)], 'request:1', now)?.tab, 'a');
  assert.equal(holderOf([editor('b', 20, now), editor('a', 10, now - IDLE_MS)], 'request:1', now)?.tab, 'b');
  assert.equal(holderOf([editor('b', 10, now), editor('a', 10, now)], 'request:1', now)?.tab, 'a');
  assert.equal(holderOf([editor('a', 10, now - IDLE_MS)], 'request:1', now)?.tab, 'a');
  assert.equal(holderOf([editor('a', 10, now)], 'request:2', now), null);
});
