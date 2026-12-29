import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csvCell, toCsv } from './csv.ts';

test('formulas are neutralised and phones stay as they are', () => {
  for (const bad of ['=1+1', '+cmd|calc', '-2+3', '@SUM(A1)', '\t=1', '+20=1']) assert.equal(csvCell(bad).replace(/^"/, '').startsWith("'"), true);
  assert.equal(csvCell('+20 1016262127'), '+20 1016262127');
  assert.equal(csvCell(-5), '-5');
});

test('commas, quotes and new lines keep one cell', () => {
  assert.equal(csvCell('أ، "ب", ج'), '"أ، ""ب"", ج"');
  assert.equal(csvCell('سطر\nتاني'), '"سطر\nتاني"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(Number.NaN), '');
});

test('the file opens in Excel with Arabic headers and dates', () => {
  const file = toCsv(['الاسم', 'التاريخ'], [['عمر', new Date(2026, 11, 29, 8, 5)]]);
  assert.equal(file, '\ufeffالاسم,التاريخ\r\nعمر,2026-12-29 08:05\r\n');
  assert.equal(toCsv(['أ'], []), '\ufeffأ\r\n');
});
