import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasNewBuild, noteBuild } from './newBuild.ts';

test('only a second, different build is news, and it stays news', () => {
  noteBuild(undefined);
  noteBuild('');
  noteBuild('a1');
  noteBuild('a1');
  noteBuild(undefined);
  assert.equal(hasNewBuild(), false);
  noteBuild('b2');
  assert.equal(hasNewBuild(), true);
  noteBuild('a1');
  assert.equal(hasNewBuild(), true);
});
