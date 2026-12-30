import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daysBack, draftFor, draftOf, matcherOf, readConditions, readDraft, writeConditions, type Condition, type Filtered } from './conditions.ts';

process.env.TZ = 'Africa/Cairo';

interface Row { name: string; city: string | null; tags: string[]; amount: number | null; at: string | number | null }

const columns: Array<Filtered<Row>> = [
  { id: 'name', value: (r) => r.name, filter: { kind: 'text' } },
  { id: 'tags', value: (r) => r.tags.join(), filter: { kind: 'choice', options: [], of: (r) => r.tags } },
  { id: 'amount', value: (r) => r.amount, filter: { kind: 'number' } },
  { id: 'at', value: (r) => (typeof r.at === 'number' ? r.at : null), filter: { kind: 'date', of: (r) => r.at } },
  { id: 'city', value: (r) => r.city },
];
const rows: Row[] = [
  { name: 'أحمد إبراهيم', city: 'a', tags: ['x', 'y'], amount: 10, at: '2026-04-23' },
  { name: 'Mona', city: null, tags: ['y'], amount: 20, at: '2026-04-24' },
  { name: '', city: 'b', tags: [], amount: null, at: null },
];
const found = (...conditions: Condition[]) => rows.map((r, i) => [matcherOf(columns, conditions, new Date('2026-04-25T00:30').getTime())(r), i] as const).filter(([ok]) => ok).map(([, i]) => i);

test('text ignores case, hamza and marks, and finds empty values', () => {
  assert.deepEqual(found({ column: 'name', op: 'contains', value: 'احمد ابراهيم' }), [0]);
  assert.deepEqual(found({ column: 'name', op: 'contains', value: 'MON' }), [1]);
  assert.deepEqual(found({ column: 'name', op: 'lacks', value: 'mon' }), [0, 2]);
  assert.deepEqual(found({ column: 'name', op: 'is', value: 'mona' }), [1]);
  assert.deepEqual(found({ column: 'name', op: 'empty', value: null }), [2]);
});

test('any of and none of over one or many values, and conditions join with and', () => {
  assert.deepEqual(found({ column: 'tags', op: 'any', value: ['x'] }), [0]);
  assert.deepEqual(found({ column: 'tags', op: 'none', value: ['x'] }), [1, 2]);
  assert.deepEqual(found({ column: 'tags', op: 'any', value: ['y'] }, { column: 'amount', op: 'gte', value: 15 }), [1]);
});

test('numbers include both ends and never match an empty value', () => {
  assert.deepEqual(found({ column: 'amount', op: 'between', value: [10, 20] }), [0, 1]);
  assert.deepEqual(found({ column: 'amount', op: 'lte', value: 10 }), [0]);
  assert.deepEqual(found({ column: 'amount', op: 'eq', value: 20 }), [1]);
});

test('dates compare calendar days, both ends included, across the change to summer time', () => {
  assert.deepEqual(found({ column: 'at', op: 'between', value: ['2026-04-23', '2026-04-24'] }), [0, 1]);
  assert.deepEqual(found({ column: 'at', op: 'before', value: '2026-04-24' }), [0]);
  assert.deepEqual(found({ column: 'at', op: 'after', value: '2026-04-23' }), [1]);
  assert.deepEqual(found({ column: 'at', op: 'last', value: 2 }), [1]);
  assert.deepEqual(daysBack(new Date('2026-04-25T00:30').getTime(), 3), ['2026-04-23', '2026-04-25']);
});

test('an unfinished condition says what is missing', () => {
  const number = { ...draftFor(1, 'amount', 'number'), op: 'between' as const };
  assert.equal(readDraft('number', number), 'value');
  assert.equal(readDraft('number', { ...number, from: 'x', to: '1' }), 'number');
  assert.equal(readDraft('number', { ...number, from: '9', to: '1' }), 'range');
  assert.deepEqual(readDraft('number', { ...number, from: '١٬٠٠٠', to: '٢٠٠٠' }), { column: 'amount', op: 'between', value: [1000, 2000] });
  assert.equal(readDraft('date', { ...draftFor(1, 'at', 'date'), from: '2026-02-30' }), 'value');
  assert.equal(readDraft('date', { ...draftFor(1, 'at', 'date'), op: 'last', from: '0' }), 'days');
  assert.equal(readDraft('choice', draftFor(1, 'tags', 'choice')), 'value');
});

test('the address holds the conditions and reads them back', () => {
  const conditions: Condition[] = [{ column: 'tags', op: 'any', value: ['x', 'y'] }, { column: 'amount', op: 'between', value: [1, 2] }, { column: 'name', op: 'empty', value: null }, { column: 'at', op: 'last', value: 7 }];
  assert.deepEqual(readConditions(columns, writeConditions(conditions)), { conditions, dropped: false });
  for (const c of conditions) assert.deepEqual(readDraft(columns.find((x) => x.id === c.column)!.filter!.kind, draftOf(1, c)), c);
});

test('what cannot be read in the address is dropped and reported', () => {
  const kept = ['amount', 'eq', 5];
  for (const bad of [['gone', 'eq', 1], ['city', 'contains', 'a'], ['amount', 'like', 1], ['amount', 'between', [2, 1]], ['amount', 'eq', [1]], ['amount', 'eq', { a: 1 }], ['tags', 'any', 'x'], 'text', null]) {
    assert.deepEqual(readConditions(columns, JSON.stringify([bad, kept])), { conditions: [{ column: 'amount', op: 'eq', value: 5 }], dropped: true }, JSON.stringify(bad));
  }
  assert.deepEqual(readConditions(columns, '[[').dropped, true);
  assert.deepEqual(readConditions(columns, '{}').dropped, true);
});

test('a number column may read numeric strings', () => {
  const codes = [{ id: 'code', value: (r: { code: string }) => r.code, filter: { kind: 'number' as const, of: (r: { code: string }) => r.code } }];
  const match = matcherOf(codes, [{ column: 'code', op: 'gte', value: 10 }], 0);
  assert.deepEqual(['9', '12', '', 'x'].map((code) => match({ code })), [false, true, false, false]);
});

test('"is" matches the name on screen when the search text of the column holds more', () => {
  const people = [{ name: 'Mona Adel', id: 2001, rank: 3 }, { name: 'Mona', id: 2002, rank: 1 }];
  const wide: Array<Filtered<(typeof people)[number]>> = [
    { id: 'name', value: (r) => r.name, text: (r) => `${r.name} ${r.id}`, filter: { kind: 'text' } },
    { id: 'rank', value: (r) => r.rank, text: (r) => `level ${r.rank}`, filter: { kind: 'text' } },
    { id: 'other', value: (r) => r.name, text: (r) => String(r.id), filter: { kind: 'text' } },
    { id: 'code', value: (r) => r.name, filter: { kind: 'text', of: (r) => String(r.id) } },
  ];
  const ids = (condition: Condition) => people.filter(matcherOf(wide, [condition], 0)).map((r) => r.id);
  assert.deepEqual(ids({ column: 'name', op: 'is', value: 'mona' }), [2002]);
  assert.deepEqual(ids({ column: 'name', op: 'is', value: 'Mona Adel 2001' }), [2001]);
  assert.deepEqual(ids({ column: 'name', op: 'contains', value: '2001' }), [2001]);
  assert.deepEqual(ids({ column: 'rank', op: 'is', value: '3' }), []);
  assert.deepEqual(ids({ column: 'code', op: 'is', value: 'Mona' }), []);
  assert.deepEqual(ids({ column: 'other', op: 'is', value: 'Mona' }), []);
});
