import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dragSelected, edgeStep } from './dragSelect.ts';

const rows = ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, pick: key !== 'c' }));
const drag = (before: string[], from: string, to: string) => [...dragSelected(rows, new Set(before), from, to)].sort();

test('a drag from an unselected row selects the range in both directions, skipping rows that cannot be selected', () => {
  assert.deepEqual(drag([], 'a', 'd'), ['a', 'b', 'd']);
  assert.deepEqual(drag([], 'd', 'a'), ['a', 'b', 'd']);
});

test('a drag from a selected row unselects, and keeps what is outside the range', () => {
  assert.deepEqual(drag(['a', 'b', 'e', 'other page'], 'b', 'd'), ['a', 'e', 'other page']);
});

test('moving back returns the rows that left the range to what they were', () => {
  assert.deepEqual(drag(['d'], 'a', 'e'), ['a', 'b', 'd', 'e']);
  assert.deepEqual(drag(['d'], 'a', 'b'), ['a', 'b', 'd']);
});

test('a row that is gone changes nothing', () => {
  assert.deepEqual(drag(['b'], 'gone', 'd'), ['b']);
});

test('the list scrolls only near its edges, faster the closer the pointer is', () => {
  assert.equal(edgeStep(300, 100, 500), 0);
  assert.ok(edgeStep(130, 100, 500) < 0 && edgeStep(105, 100, 500) < edgeStep(130, 100, 500));
  assert.ok(edgeStep(470, 100, 500) > 0 && edgeStep(495, 100, 500) > edgeStep(470, 100, 500));
  assert.equal(edgeStep(900, 100, 500), 16);
});
