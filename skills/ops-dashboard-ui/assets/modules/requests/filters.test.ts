import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FILTER_KEYS, inTime, matches, nextBucket } from './filters.ts';
import type { ServiceRequest } from './types.ts';

const row: ServiceRequest = { id: '1', name: 'A', phone: '', channel: 'phone', stage: 'new', owner: 'u8', city: 'giza', services: ['cooling', 'painting'], priority: 'high', score: 60, budget: 5000, deposit: null, created: new Date('2026-03-10T15:00').getTime(), due: null, last: null, missed: 0, events: [], notes: [], quotes: [] };
const look = { tierOf: () => 'good', teamOf: (owner: string | null) => (owner === 'u8' ? ['u5', 'u2'] : []) };
const ok = (f: Record<string, string>) => matches(row, f, look);

test('no filter keeps everything', () => assert.ok(ok({}) && ok(Object.fromEntries(FILTER_KEYS.map((k) => [k, ''])))));
test('several values in one filter mean any of them', () => {
  assert.ok(ok({ city: 'cairo,giza', service: 'plumbing,painting' }));
  assert.ok(!ok({ city: 'cairo', service: 'painting' }));
});
test('different filters must all pass', () => assert.ok(ok({ team: 'u5', channel: 'phone', tier: 'good' }) && !ok({ team: 'u5', channel: 'email' })));
test('a range leaves out rows without a value', () => {
  assert.ok(ok({ budgetMin: '5000', budgetMax: '5000' }));
  assert.ok(!ok({ depositMax: '100' }));
});
test('the last day of a date range counts whole', () => assert.ok(ok({ from: '2026-03-10', to: '2026-03-10' }) && !ok({ to: '2026-03-09' })));
test('unassigned is a value of its own', () => assert.ok(matches({ ...row, owner: null }, { owner: 'none' }, look) && !ok({ owner: 'none' })));
test('late, soon and no date are different', () => {
  const now = Date.now();
  assert.ok(inTime({ ...row, due: now - 1 }, 'late', now) && inTime({ ...row, due: now + 1000 }, '1', now) && !inTime(row, 'late', now));
  assert.equal(nextBucket(null, now).id, 'none');
  assert.equal(nextBucket(now - 1, now).rank, 0);
});
