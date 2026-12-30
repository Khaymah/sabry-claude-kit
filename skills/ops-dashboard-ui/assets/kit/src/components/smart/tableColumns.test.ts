import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrange, dropSpot, reorderShown, togglePin } from './tableColumns.ts';

const order = ['phone', 'owner', 'status', 'amount'];

test('pinned columns go to their ends and keep their own order', () => {
  assert.deepEqual(arrange(order, ['owner'], { amount: 'start', phone: 'end' }), { start: ['amount'], middle: ['status'], end: ['phone'] });
});

test('pressing the same side again unpins, the other side moves it', () => {
  assert.deepEqual(togglePin({}, 'owner', 'start'), { owner: 'start' });
  assert.deepEqual(togglePin({ owner: 'start' }, 'owner', 'end'), { owner: 'end' });
  assert.deepEqual(togglePin({ owner: 'end' }, 'owner', 'end'), {});
});

test('a move among the shown columns keeps hidden and pinned ones in place', () => {
  const shown = ['phone', 'status', 'amount'];
  assert.deepEqual(reorderShown(order, shown, 0, 2), ['owner', 'status', 'amount', 'phone']);
  assert.deepEqual(reorderShown(order, shown, 2, 0), ['amount', 'phone', 'owner', 'status']);
  assert.deepEqual(reorderShown(order, shown, 1, 1), order);
});

test('the drop place follows the middle of the held column, in both directions', () => {
  const ltr = [{ left: 0, width: 100 }, { left: 100, width: 60 }, { left: 160, width: 100 }];
  assert.deepEqual(dropSpot(ltr, 0, 20, false), { to: 0, shifts: [20, 0, 0] });
  assert.deepEqual(dropSpot(ltr, 0, 100, false), { to: 1, shifts: [100, -100, 0] });
  assert.deepEqual(dropSpot(ltr, 2, -200, false), { to: 0, shifts: [100, 100, -200] });
  const rtl = [{ left: 160, width: 100 }, { left: 100, width: 60 }, { left: 0, width: 100 }];
  assert.deepEqual(dropSpot(rtl, 0, -100, true), { to: 1, shifts: [-100, 100, 0] });
});

test('a wide column or a tall row pushed to the end takes the last place', () => {
  const boxes = [{ left: 0, width: 100 }, { left: 100, width: 40 }];
  assert.equal(dropSpot(boxes, 0, 40, false).to, 1);
  assert.equal(dropSpot(boxes, 0, 30, false).to, 0);
  const mirrored = [{ left: 40, width: 100 }, { left: 0, width: 40 }];
  assert.equal(dropSpot(mirrored, 0, -40, true).to, 1);
});
