import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nothingToShow, type QueryOnScreen } from './pageQueries.ts';

const query = (data: unknown, shell = false): QueryOnScreen => ({ meta: shell ? { shell: true } : undefined, observers: [{ getCurrentResult: () => ({ data }) }] });

test('a page is empty when none of its own queries has data', () => {
  assert.equal(nothingToShow([query(undefined)]), true);
  assert.equal(nothingToShow([query(undefined), query([1])]), false);
  assert.equal(nothingToShow([]), false);
});

test('shell and badge queries count neither way', () => {
  assert.equal(nothingToShow([query(undefined), query(3, true)]), true);
  assert.equal(nothingToShow([query(undefined, true)]), false);
});
