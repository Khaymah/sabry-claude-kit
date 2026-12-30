import assert from 'node:assert/strict';
import { test } from 'node:test';
import { droppedPins, leadCount, needsOffsets, pinOffsets } from './tableCells.ts';

const columns = [{ id: '__select', pin: 'start' as const }, { id: 'name', pin: 'start' as const }, { id: 'owner', pin: 'start' as const }, { id: 'phone' }, { id: 'amount', pin: 'end' as const }, { id: '__actions', pin: 'end' as const }];

test('each pinned column sits after the ones pinned before it, from its own side', () => {
  assert.deepEqual(pinOffsets(columns, () => 100), { __select: 0, name: 100, owner: 200, __actions: 0, amount: 100 });
});

test('the usual first column and actions column need no measuring', () => {
  assert.equal(needsOffsets([{ id: '__select', pin: 'start' }, { id: 'name', pin: 'start' }, { id: 'phone' }, { id: '__actions', pin: 'end' }]), false);
  assert.equal(needsOffsets(columns), true);
});

test('pins stop where the rest would have no room, start columns kept before end ones', () => {
  assert.deepEqual(droppedPins(columns, () => 100, 2000), []);
  assert.deepEqual(droppedPins(columns, () => 100, 640), ['amount', '__actions'].filter((id) => id === 'amount'));
  assert.deepEqual(droppedPins(columns, () => 100, 460), ['owner', '__actions', 'amount']);
});

test('the lead columns are the control columns before the first data column', () => {
  assert.equal(leadCount(['__select', '__expand', 'name', '__actions']), 2);
  assert.equal(leadCount(['name']), 0);
});
