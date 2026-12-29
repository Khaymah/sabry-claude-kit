import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepValid, resetOnly } from './preferenceRules.ts';

const choices = [{ id: 'mode', options: [{ value: 'dark' }, { value: 'light' }] }, { id: 'density', options: [{ value: 'compact' }, { value: 'roomy' }] }];

test('saved values that are no longer offered are dropped and the rest are kept', () => {
  assert.deepEqual(keepValid({ mode: 'light', density: 'huge', userId: 'u2' }, choices), { mode: 'light' });
  assert.deepEqual(keepValid(null, choices), {});
  assert.deepEqual(keepValid('light', choices), {});
});

test('resetting one section leaves the other sections alone', () => {
  const now = { mode: 'light', density: 'roomy' };
  assert.deepEqual(resetOnly(now, { mode: 'dark', density: 'compact' }, ['mode']), { mode: 'dark', density: 'roomy' });
  assert.deepEqual(now, { mode: 'light', density: 'roomy' });
});
