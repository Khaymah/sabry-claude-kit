import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanPhone, parseNumber } from './parseNumber.ts';

test('numbers people type', () => {
  assert.deepEqual(['4,500,000', '٤٥٠٠', '12.5%', '١٢٫٥', '-3'].map(parseNumber), [4_500_000, 4500, 12.5, 12.5, -3]);
  for (const bad of ['', 'abc', '1,2', '12-3']) assert.equal(parseNumber(bad), null, bad);
});
test('the Arabic minus and direction marks are read', () => {
  assert.deepEqual(['\u061C-5', '\u200F\u221212', '\u2066-٣\u2069'].map(parseNumber), [-5, -12, -3]);
});
test('phones keep the plus and refuse what Excel broke', () => {
  assert.equal(cleanPhone('+20 101 234 5678'), '+201012345678');
  assert.equal(cleanPhone('٠١٠١٢٣٤٥٦٧٨'), '01012345678');
  for (const bad of ['2.01012E+11', '0100', '']) assert.equal(cleanPhone(bad), null, bad);
});
