import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffKinds } from './diffKinds.ts';

test('a git patch keeps its file headers apart from its changes', () => {
  const lines = ['diff --git a/a.md b/a.md', '--- a/a.md', '+++ b/a.md', '@@ -1,2 +1,2 @@', ' same', '--- a removed rule', '+++ an added rule', 'diff --git a/b.md b/b.md', '+++ b/b.md'];
  assert.deepEqual(diffKinds(lines, true), ['meta', 'meta', 'meta', 'hunk', 'same', 'del', 'add', 'meta', 'meta']);
});

test('a plain line diff has no headers', () => {
  assert.deepEqual(diffKinds(['--- was a rule', '+now text', ' kept', '@@ kept too'], false), ['del', 'add', 'same', 'same']);
});
