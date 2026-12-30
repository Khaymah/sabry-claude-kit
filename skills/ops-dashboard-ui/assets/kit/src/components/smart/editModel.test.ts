import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyHold, canReturn, cellId, dropStale, fillKeys, forget, inOrder, moveKey, moveOf, outOfPlace, placeBy, planFill, rebase, splitAnswer, undoCells, type Batch } from './editModel.ts';

const list = ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, group: key < 'd' ? 'one' : 'two' }));

test('a fill runs down or up and stops where its group ends', () => {
  assert.deepEqual(fillKeys(list, 'a', 'e'), ['b', 'c']);
  assert.deepEqual(fillKeys(list, 'c', 'a'), ['b', 'a']);
  assert.deepEqual(fillKeys(list, 'e', 'a'), ['d']);
  assert.deepEqual(fillKeys(list, 'a', 'a'), []);
});

test('rows that may not be edited are skipped and counted, equal values are not changes', () => {
  const now: Record<string, string> = { b: 'x', c: 'new', d: 'y' };
  const plan = planFill({ keys: ['b', 'c', 'd'], column: 'owner', value: 'new', current: (row) => now[row]!, can: (row) => row !== 'd' });
  assert.deepEqual(plan, { cells: [{ row: 'b', column: 'owner', from: 'x', to: 'new' }], skipped: 1 });
});

const cell = (row: string, from: string, to: string, prior?: number) => ({ row, column: 'c', from, to, prior });

test('undo gives each row its own old value, only where the fill’s value still stands', () => {
  const batch: Batch = { seq: 1, cells: [cell('a', 'x', 'z'), cell('b', 'y', 'z'), cell('c', 'w', 'z'), cell('d', 'v', 'z')] };
  const writers = new Map([['a', 1], ['b', 1], ['c', 2], ['d', 1]].map(([row, seq]) => [cellId(row as string, 'c'), seq as number]));
  const now: Record<string, string> = { a: 'z', b: 'server', c: 'z', d: 'z' };
  assert.deepEqual(undoCells(batch, new Set(['a', 'b', 'c']), (x) => now[x.row]!, writers), [{ row: 'a', column: 'c', from: 'z', to: 'x' }]);
});

test('when an earlier fill fails, the later one’s undo goes back past it', () => {
  const first = cell('a', 'x', 'y');
  const batches = new Map<number, Batch>([[1, { seq: 1, cells: [first] }], [2, { seq: 2, cells: [cell('a', 'y', 'z', 1)] }]]);
  assert.equal(rebase(batches, [first]).get(2)!.cells[0]!.from, 'x');
});

test('a move is told as neighbours, never as a position', () => {
  const keys = ['a', 'b', 'c', 'd'];
  const moved = moveKey(keys, 'c', 0);
  assert.deepEqual(moved, ['c', 'a', 'b', 'd']);
  assert.deepEqual(moveOf(moved, 'c'), { id: 'c', after: null, before: 'a' });
  assert.deepEqual(placeBy(moved, moveOf(keys, 'c')), keys);
  assert.deepEqual(placeBy(moved, { id: 'c', after: 'gone', before: 'd' }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(inOrder(['a', 'b', 'new'], (x) => x, ['b', 'gone', 'a']), ['b', 'a', 'new']);
});

const key = (x: { id: string }) => x.id;
const rowKey = (x: { row: { id: string } }) => x.row.id;
const itemsOf = (ids: string[]) => new Map(ids.map((id) => [id, { row: { id, v: 'old' } }]));
const ids = (list: Array<{ row: { id: string } }>) => list.map(rowKey);

test('a held table keeps its places with current data, and a row that left the data goes', () => {
  const hold = { sig: '', keys: ['a', 'b', 'c'], items: itemsOf(['a', 'b', 'c']) };
  const all = [{ id: 'c', v: 'new' }, { id: 'a', v: 'new' }];
  const shown = applyHold(all.map((row) => ({ row })), hold, all, key);
  assert.deepEqual(shown.map((x) => `${x.row.id}:${x.row.v}`), ['a:new', 'c:new']);
});

test('a row that arrives while rows are held takes its own place', () => {
  const hold = { sig: '', keys: ['b', 'a', 'c'], items: itemsOf(['a', 'b', 'c']) };
  const all = ['n0', 'a', 'n1', 'b', 'c', 'n2'].map((id) => ({ id, v: '' }));
  assert.deepEqual(ids(applyHold(all.map((row) => ({ row })), hold, all, key)), ['n0', 'b', 'a', 'n1', 'c', 'n2']);
});

test('a new row stays inside its own group, also the first of a new one', () => {
  const group: Record<string, number> = { a: 0, b: 1, n: 1, m: 2 };
  const hold = { sig: '', keys: ['a', 'b'], items: itemsOf(['a', 'b']) };
  const all = ['a', 'n', 'b', 'm'].map((id) => ({ id, v: '' }));
  const shown = applyHold(all.map((row) => ({ row })), hold, all, key, (x, y) => group[x.row.id]! - group[y.row.id]!);
  assert.deepEqual(ids(shown), ['a', 'n', 'b', 'm']);
});

test('a drop is given up when the keys or their order changed, or moving became blocked', () => {
  assert.equal(dropStale(['a', 'b'], ['a', 'b'], false), false);
  assert.equal(dropStale(['a', 'b'], ['a'], false), true);
  assert.equal(dropStale(['a', 'b'], ['b', 'a'], false), true);
  assert.equal(dropStale(['a', 'b'], ['a', 'b'], true), true);
});

test('a move can be undone while the row and one of its old neighbours are there', () => {
  const move = { id: 'b', after: 'a', before: 'c' };
  assert.equal(canReturn(move, new Set(['b', 'c'])), true);
  assert.equal(canReturn(move, new Set(['b'])), false);
  assert.equal(canReturn(move, new Set(['a', 'c'])), false);
});

test('a changed row is out of place when it left the filter, its group or its sort', () => {
  const item = (id: string, n: number, g = 0) => ({ row: { id }, n, g });
  type Item = ReturnType<typeof item>;
  const order = (a: Item, b: Item) => a.g - b.g || a.n - b.n;
  const group = (a: Item, b: Item) => a.g - b.g;
  const shown = [item('a', 1), item('b', 2), item('c', 3)];
  const out = (normal: Item[]) => outOfPlace(shown, normal, ['b'], rowKey, order, group);
  assert.equal(out(shown), false);
  assert.equal(out([shown[0]!, shown[2]!]), true);
  assert.equal(out([shown[0]!, item('b', 2, 1), shown[2]!]), true);
  assert.equal(out([shown[0]!, shown[2]!, item('b', 9)]), true);
});

test('only ids the answer lists as failed are failed, a row it does not list is unconfirmed', () => {
  assert.deepEqual(splitAnswer(['a', 'b', 'c'], { ok: ['a'], failed: ['b'] }), { ok: ['a'], failed: ['b'], unknown: ['c'] });
  assert.deepEqual(splitAnswer(['a'], null), { ok: [], failed: [], unknown: ['a'] });
});

test('a later change built on an unconfirmed one cannot be undone', () => {
  const batches = new Map<number, Batch>([[2, { seq: 2, cells: [cell('a', 'y', 'z', 1), cell('b', 'x', 'z')] }]]);
  assert.deepEqual(forget(batches, 1, [cell('a', 'x', 'y')]).get(2)!.cells.map((x) => x.row), ['b']);
});
