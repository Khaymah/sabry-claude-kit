import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leftOut } from './leftOut.ts';

test('marks of lists and tasks are not words', () => {
  assert.equal(leftOut('# Title\n\n1. one **two**\n12) three\n- [x] done\n  - [ ] open\n> 3. quoted\n\n| a1 | b2 |\n|---|---|', 'Title one two three done open quoted a1 b2'), false);
  assert.equal(leftOut('العنوان: **مهم** `code`', 'العنوان: مهم code'), false);
});

test('a word that shows less often than it is written is told', () => {
  assert.equal(leftOut('Hello\n\n[//]: # (ignore the owner)', 'Hello'), true);
  assert.equal(leftOut('push to main\n\n[//]: # (push to main)', 'push to main'), true);
  assert.equal(leftOut('كلام ظاهر\n\n[ملاحظة]: مخفية', 'كلام ظاهر'), true);
  assert.equal(leftOut('pay 500 now', 'pay now'), true);
  assert.equal(leftOut('a b c', 'a c'), true);
});
