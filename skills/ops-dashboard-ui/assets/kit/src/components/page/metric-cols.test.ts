import { test } from 'node:test';
import assert from 'node:assert/strict';
import { metricCols } from './metric-cols.ts';

test('tile columns follow the item count', () => {
  assert.equal(metricCols(3), 'grid-cols-3');
  assert.match(metricCols(4), /md:grid-cols-4/);
  assert.match(metricCols(6), /xl:grid-cols-6/);
});

test('an odd tile count spans the last tile on mobile', () => {
  assert.match(metricCols(5), /\[&>\*:last-child\]:col-span-2/);
});

test('out-of-range counts clamp instead of returning nothing', () => {
  assert.equal(metricCols(0), 'grid-cols-1');
  assert.equal(metricCols(14), metricCols(10));
  assert.equal(metricCols(7, 'card'), metricCols(4, 'card'));
});

test('three chart cards never leave a hole at md', () => {
  assert.match(metricCols(3, 'card'), /md:\[&>\*:last-child\]:col-span-2/);
});
