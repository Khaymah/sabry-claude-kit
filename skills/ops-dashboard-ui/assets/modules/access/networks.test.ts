import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entryProblem, ipAllowed } from './networks.ts';

test('an address matches itself and its range only', () => {
  assert.equal(ipAllowed('203.0.113.10', ['203.0.113.0/24']), true);
  assert.equal(ipAllowed('203.0.113.10', ['203.0.113.99/24']), true);
  assert.equal(ipAllowed('203.0.114.0', ['203.0.113.0/24']), false);
  assert.equal(ipAllowed('255.255.255.255', ['255.255.255.255/32']), true);
});
test('an empty list, broken entries and broken addresses never open the door', () => {
  assert.equal(ipAllowed('203.0.113.10', []), false);
  assert.equal(ipAllowed('203.0.113.10', ['', 'x', '203.0.113', '203.0.113.10/33']), false);
  for (const ip of ['', '::1', '203.0.113.256', '1e2.0.0.1']) assert.equal(ipAllowed(ip, ['0.0.0.0/8', '203.0.113.0/24']), false);
});
test('entries are checked before they are saved', () => {
  assert.equal(entryProblem('203.0.113.0/24'), null);
  for (const bad of ['', '203.0', '300.1.1.1', '1.1.1.1/', '1.1.1.1/24/8']) assert.equal(entryProblem(bad), 'form');
  assert.equal(entryProblem('0.0.0.0/0'), 'wide');
  assert.equal(entryProblem('10.1.1.1', ['10.1.1.1']), 'twice');
});
