import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBytes } from './formatBytes.ts';

test('bytes are shown in the largest unit that keeps the number readable', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(10 * 1024), '10 KB');
  assert.equal(formatBytes(1536 * 1024), '1.5 MB');
  assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(formatBytes(-4), '0 B');
});
