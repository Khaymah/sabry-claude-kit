import assert from 'node:assert/strict';
import { test } from 'node:test';
import { totalsOf } from './tableTotals.ts';

const rows = [{ name: 'a', amount: 10 }, { name: '', amount: null }, { name: 'c', amount: 5 }];
type Row = (typeof rows)[number];

test('only the columns that ask get a total', () => {
  const totals = totalsOf<Row>(
    [
      { id: 'name', value: (r) => r.name, total: 'count' },
      { id: 'amount', value: (r) => r.amount, total: 'sum', formatTotal: (n) => `EGP ${n}` },
      { id: 'other', value: (r) => r.name },
      { id: 'note', value: (r) => r.name, total: (all) => `${all.length} to review` },
    ],
    rows,
    (n) => `#${n}`,
  );
  assert.deepEqual(totals, { name: '#2', amount: 'EGP 15', note: '3 to review' });
});
