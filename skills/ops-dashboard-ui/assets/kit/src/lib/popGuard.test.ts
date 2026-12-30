import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardPop, popHeld, rearmGuards } from './popGuard.ts';

test('the newest guard is asked first, the first one that holds ends the asking, and a removed guard is not asked', () => {
  const asked: string[] = [];
  const guard = (name: string, holds: boolean) => guardPop({ holds: () => { asked.push(name); return holds; }, rearm: () => void asked.push(`${name} rearmed`) });
  assert.equal(popHeld(), false);
  const drop = [guard('a', true), guard('b', true), guard('c', false)];
  assert.equal(popHeld(), true);
  assert.deepEqual(asked.splice(0), ['c', 'b']);
  rearmGuards();
  assert.deepEqual(asked.splice(0), ['a rearmed', 'b rearmed', 'c rearmed']);
  drop[1]!();
  assert.equal(popHeld(), true);
  assert.deepEqual(asked.splice(0), ['c', 'a']);
  drop.forEach((remove) => remove());
  assert.equal(popHeld(), false);
});
