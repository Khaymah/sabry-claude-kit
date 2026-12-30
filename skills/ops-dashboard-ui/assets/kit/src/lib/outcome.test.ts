import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, isDown } from './outcome.ts';

test('only an explicit 401 ends the session', () => {
  assert.equal(classify(401, true), 'signedOut');
  for (const status of [null, 0, 200, 302, 400, 403, 404, 408, 409, 429, 500, 502, 503, 504]) assert.notEqual(classify(status, true), 'signedOut');
});

test('no answer or an offline browser is a lost connection', () => {
  assert.equal(classify(null, true), 'offline');
  assert.equal(classify(null, false), 'offline');
  assert.equal(classify(503, false), 'offline');
});

test('a successful answer wins over a browser that says offline', () => {
  assert.equal(classify(200, false), 'ok');
});

test('gateway and server errors mean the server is not answering', () => {
  for (const status of [408, 500, 502, 503, 504]) assert.equal(classify(status, true), 'unreachable');
});

test('other answers come from a server that is there', () => {
  assert.equal(classify(204, true), 'ok');
  assert.equal(classify(304, true), 'ok');
  for (const status of [403, 404, 422, 429]) assert.equal(classify(status, true), 'error');
  assert.equal(isDown('error'), false);
  assert.equal(isDown('unreachable'), true);
});
