import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIRST_ROLES, grantsOf, nameProblem, type Role } from './roles.ts';

const custom: Role = { id: 'R1', name: 'Senior', custom: true, pages: ['requests', 'access'], perms: ['data.export'] };
const roles = [...FIRST_ROLES, custom];

test('the owner keeps everything even with an empty definition', () => assert.deepEqual(grantsOf(roles.map((r) => (r.id === 'owner' ? { ...r, pages: [], perms: [] } : r)), 'owner'), { pages: null, perms: null }));
test('the roles page needs the permission too, not only the page', () => {
  assert.deepEqual(grantsOf(roles, 'R1').pages, ['requests']);
  assert.deepEqual(grantsOf([...FIRST_ROLES, { ...custom, perms: ['access.edit'] }], 'R1').pages, ['requests', 'access']);
});
test('a role that was deleted falls back to the smallest one', () => assert.deepEqual(grantsOf(roles, 'gone'), grantsOf(roles, 'member')));
test('role names stay unique', () => {
  assert.equal(nameProblem(['Senior'], ' senior '), 'taken');
  assert.equal(nameProblem(['Senior'], ' '), 'short');
  assert.equal(nameProblem(['Senior'], 'Junior'), null);
});
