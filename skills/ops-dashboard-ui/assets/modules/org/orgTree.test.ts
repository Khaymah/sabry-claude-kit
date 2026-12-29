import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTree, canPlace, nearestZone, parentOf, teamOf, type OrgNode, type Placed } from './orgTree.ts';

const p = (id: string, level: number, boss: string | null, active = true): Placed => ({ id, level, boss, active });
const users = [p('top', 0, null), p('m', 1, 'top'), p('l1', 2, 'm'), p('l2', 2, 'm'), p('l3', 2, 'm', false), p('a', 3, 'l1'), p('lost', 3, 'gone')];
const get = (id: string) => users.find((u) => u.id === id)!;

test('everyone appears once under one root', () => {
  const count = (nodes: Array<OrgNode<Placed>>): number => nodes.reduce((sum, n) => sum + 1 + count(n.children), 0);
  assert.equal(buildTree(users).length, 1);
  assert.equal(count(buildTree(users)), users.length);
});
test('someone whose manager is gone lands under the top', () => assert.equal(parentOf(users, get('lost'))?.id, 'top'));
test('a team includes indirect members', () => assert.deepEqual(teamOf(users, 'm').map((u) => u.id).sort(), ['a', 'l1', 'l2', 'l3']));
test('a person moves only to another active manager one level up', () => {
  assert.equal(canPlace(users, get('a'), get('l2')), true);
  for (const id of ['l1', 'l3', 'm', 'a']) assert.equal(canPlace(users, get('a'), get(id)), false, id);
  assert.equal(canPlace(users, get('m'), get('top')), false);
});
test('a dropped card goes to the team under it, or the closest one within reach', () => {
  const zones = [{ id: 'a', left: 0, right: 200, top: 0, bottom: 400 }, { id: 'b', left: 220, right: 420, top: 0, bottom: 400 }];
  assert.equal(nearestZone(zones, 300, 390), 'b');
  assert.equal(nearestZone(zones, 208, 100), 'a');
  assert.equal(nearestZone(zones, 300, 600), null);
  assert.equal(nearestZone([{ id: 'big', left: -50, right: 500, top: -50, bottom: 500 }, ...zones], 100, 100), 'a');
});
