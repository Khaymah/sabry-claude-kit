import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardPop, popHeld, rearmGuards } from './popGuard.ts';

test('the first guard that holds is the only one asked, and a removed guard is not', () => {
  const asked: string[] = [];
  const guard = (name: string, holds: boolean) => guardPop({ holds: () => { asked.push(name); return holds; }, rearm: () => void asked.push(`${name} rearmed`) });
  assert.equal(popHeld(), false);
  const drop = [guard('a', false), guard('b', true), guard('c', true)];
  assert.equal(popHeld(), true);
  assert.deepEqual(asked.splice(0), ['a', 'b']);
  rearmGuards();
  assert.deepEqual(asked.splice(0), ['a rearmed', 'b rearmed', 'c rearmed']);
  drop[1]!();
  assert.equal(popHeld(), true);
  assert.deepEqual(asked.splice(0), ['a', 'c']);
  drop.forEach((remove) => remove());
  assert.equal(popHeld(), false);
});
