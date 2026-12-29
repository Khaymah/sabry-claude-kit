import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, inputDate, monthCells } from './days.ts';

test('a month is whole weeks that start on the chosen day', () => {
  for (const first of [0, 1, 6]) for (let m = 0; m < 12; m += 1) {
    const cells = monthCells(2026, m, first);
    assert.equal(cells.length % 7, 0);
    assert.equal(new Date(cells[0]!).getDay(), first);
    assert.ok(cells.includes(new Date(2026, m, 1).getTime()) && cells.includes(new Date(2026, m + 1, 0).getTime()));
  }
});
test('adding days crosses months', () => assert.equal(inputDate(addDays(new Date(2026, 0, 31).getTime(), 1)), '2026-02-01'));
