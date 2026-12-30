import assert from 'node:assert/strict';
import { test } from 'node:test';
import { routePath } from './routePath.ts';

test('an app at the root owns every path', () => {
  assert.equal(routePath('/', '/'), '/');
  assert.equal(routePath('/records', '/'), '/records');
});

test('an app under a basename owns only the paths below it', () => {
  assert.equal(routePath('/admin', '/admin'), '/');
  assert.equal(routePath('/admin/', '/admin'), '/');
  assert.equal(routePath('/admin/records', '/admin'), '/records');
  assert.equal(routePath('/administrators', '/admin'), null);
  assert.equal(routePath('/login', '/admin'), null);
});
