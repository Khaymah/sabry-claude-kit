import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byGroup, domKey, keptKeys, membersOf, pageOf, pageOfGroup, startsGroup, type Placed } from './tableModel.ts';

const make = (id: string, count: number): Array<Placed<string>> => Array.from({ length: count }, (_, i) => ({ row: `${id}${i}`, bucket: { id, rank: 0, label: 'Same name' } }));
const list = [...make('a', 30), ...make('b', 30)];
const asked = { grouped: true, fold: undefined, page: 1, limit: 25 };

test('groups with one name stay apart', () => {
  assert.equal(membersOf(list).size, 2);
  assert.deepEqual(list.map((_, i) => i).filter((i) => startsGroup(list, i)), [0, 30]);
  assert.ok(byGroup(list[0]!.bucket, list[30]!.bucket) < 0);
});

test('a folded group takes one place and the page fills with the next rows', () => {
  const page = pageOf(list, { ...asked, fold: { all: false, except: ['a'] } });
  assert.deepEqual([page.shown.length, page.shown[0]!.row, page.shown[1]!.row, page.pages], [25, 'a0', 'b0', 2]);
  assert.deepEqual(page.range, { from: 1, to: 54 });
  assert.deepEqual(pageOf(list, { ...asked, page: 2, fold: { all: false, except: ['a'] } }).range, { from: 55, to: 60 });
});

test('fold all covers every group, not only the first page', () => {
  const page = pageOf(list, { ...asked, fold: { all: true, except: [] } });
  assert.deepEqual([page.shown.map((x) => x.row), page.pages, page.shut], [['a0', 'b0'], 1, true]);
});

test('with nothing folded the pages are plain', () => {
  const page = pageOf(list, { ...asked, page: 3 });
  assert.deepEqual([page.shown.length, page.pages, page.range, page.shut], [10, 3, undefined, false]);
});

test('a server page is shown as it came', () => {
  const page = pageOf(list.slice(0, 25), { ...asked, fold: { all: true, except: [] }, server: { total: 60 } });
  assert.deepEqual([page.shown.length, page.pages], [25, 3]);
  assert.equal(pageOf(list, { ...asked, page: 2, server: { total: 0, hasNext: true } }).pages, 3);
});

test('rows that left the page are forgotten, and nothing changes when none did', () => {
  const keys = new Set(['a', 'b']);
  assert.equal(keptKeys(keys, new Set(['a', 'b', 'c'])), keys);
  assert.deepEqual([...keptKeys(keys, new Set(['b']))], ['b']);
});

test('a key with spaces makes a usable id', () => {
  assert.equal(/\s/.test(domKey('row 1')), false);
  assert.notEqual(domKey('row 1'), domKey('row-1'));
});

test('a group is found on the page where it starts once folded', () => {
  assert.equal(pageOfGroup(list, 'a', { ...asked, fold: { all: false, except: ['a'] } }), 1);
  assert.equal(pageOfGroup(list, 'b', { ...asked, fold: { all: false, except: ['b'] } }), 2);
});
