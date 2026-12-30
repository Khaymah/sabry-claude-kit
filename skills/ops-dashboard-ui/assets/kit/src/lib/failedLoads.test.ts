import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markRetried, retryFailed, takeRetried, watchLoad } from './failedLoads.ts';

test('a failed load is renewed once, a good one never', async () => {
  let renewed = 0;
  await assert.rejects(watchLoad(Promise.reject(new Error('no chunk')), () => { renewed += 1; }));
  await watchLoad(Promise.resolve(1), () => { renewed += 10; });
  assert.equal(renewed, 0);
  retryFailed();
  retryFailed();
  assert.equal(renewed, 1);
});

test('a load that succeeds clears the reload flag', async () => {
  markRetried();
  await watchLoad(Promise.resolve(1), () => {});
  assert.equal(takeRetried(), false);
});

test('a load that fails again keeps the flag, and it is taken once', async () => {
  markRetried();
  await assert.rejects(watchLoad(Promise.reject(new Error('no chunk')), () => {}));
  assert.equal(takeRetried(), true);
  assert.equal(takeRetried(), false);
  retryFailed();
});
