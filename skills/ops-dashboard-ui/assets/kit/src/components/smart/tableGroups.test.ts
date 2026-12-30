import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldEvery, isFolded, toggleFold } from './tableGroups.ts';

test('one group folds and opens by itself', () => {
  const fold = toggleFold(undefined, 'new');
  assert.equal(isFolded(fold, 'new'), true);
  assert.equal(isFolded(fold, 'done'), false);
  assert.equal(isFolded(toggleFold(fold, 'new'), 'new'), false);
});

test('fold all covers groups not seen yet, and one can still be opened', () => {
  const fold = toggleFold(foldEvery(true), 'new');
  assert.equal(isFolded(fold, 'new'), false);
  assert.equal(isFolded(fold, 'later'), true);
  assert.equal(isFolded(foldEvery(false), 'new'), false);
});
