import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterReady, nextRun, passes, reversed, type Filter, type Op } from './spec.ts';

const f = (op: Op, a = '', b = '', list: string[] = []): Filter => ({ id: '1', col: 'x', op, a, b, list });
const now = new Date(2026, 11, 29, 10, 0).getTime();

test('a half-written filter is not used', () => {
  assert.deepEqual([f('has'), f('in'), f('range', '1'), f('last', '0'), f('last', '1.5'), f('min', 'x')].map((x) => filterReady(x, 'number') || filterReady(x, 'date') || filterReady(x, 'text') || filterReady(x, 'pick')), [false, false, false, false, false, false]);
  assert.equal(filterReady(f('empty'), 'number'), true);
  assert.equal(filterReady(f('has', 'a'), 'number'), false);
});

test('dates include the whole last day', () => {
  const evening = new Date(2026, 11, 29, 23, 30).getTime();
  assert.equal(passes(evening, f('range', '2026-12-01', '2026-12-29'), 'date', now), true);
  assert.equal(passes(evening, f('max', '2026-12-28'), 'date', now), false);
  assert.equal(passes(now - 6 * 86_400_000, f('last', '7'), 'date', now), true);
  assert.equal(passes(now - 8 * 86_400_000, f('last', '7'), 'date', now), false);
});

test('empty values only match the empty filter, and zero is a value', () => {
  assert.equal(passes(null, f('max', '5'), 'number', now), false);
  assert.equal(passes('', f('empty'), 'text', now), true);
  assert.equal(passes(0, f('empty'), 'number', now), false);
  assert.equal(passes(0, f('range', '0', '5'), 'number', now), true);
});

test('text, choices and reversed ranges', () => {
  assert.equal(passes('Ahmed Ali', f('has', ' ali '), 'text', now), true);
  assert.equal(passes('متابعة', f('in', '', '', ['new', 'متابعة']), 'pick', now), true);
  assert.equal(reversed(f('range', '9', '3'), 'number'), true);
  assert.equal(reversed(f('range', '3', '9'), 'number'), false);
});

test('the next run is always ahead', () => {
  assert.equal(nextRun('day', '08:00', now), new Date(2026, 11, 30, 8, 0).getTime());
  assert.equal(nextRun('day', '11:00', now), new Date(2026, 11, 29, 11, 0).getTime());
  assert.equal(nextRun('week', '08:00', now), new Date(2027, 0, 3, 8, 0).getTime());
  assert.equal(nextRun('month', '08:00', now), new Date(2027, 0, 1, 8, 0).getTime());
  assert.equal(nextRun('week', '08:00', new Date(2026, 11, 27, 9, 0).getTime()), new Date(2027, 0, 3, 8, 0).getTime());
});

test('real dates filter like stamps', () => assert.equal(passes(new Date(2026, 11, 29, 9), f('range', '2026-12-29', '2026-12-29'), 'date', now), true));
