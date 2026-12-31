import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directionOf } from './direction.ts';

test('a block that is largely Arabic reads from the right, whatever word it starts with', () => {
  assert.equal(directionOf('Stack والاستضافة'), 'rtl');
  assert.equal(directionOf('Refactor لمشروع قائم'), 'rtl');
  assert.equal(directionOf('PR 41: ابدأ من هنا'), 'rtl');
  assert.equal(directionOf('الأهداف'), 'rtl');
});

test('anything else follows its own first letter', () => {
  assert.equal(directionOf('Node + Express / Fastify'), 'auto');
  assert.equal(directionOf('The client asked for a page named الرئيسية in the main menu'), 'auto');
  assert.equal(directionOf('2026-12-31'), 'auto');
  assert.equal(directionOf(''), 'auto');
});
