import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeNow, matchStep, otpLink, toBase32 } from './totp.ts';

const secret = toBase32(new TextEncoder().encode('12345678901234567890'));

test('codes match the RFC 6238 vectors', () => {
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']] as const) assert.equal(codeNow(secret, seconds * 1000), code);
});

test('a code works one step around now, and only once', () => {
  const at = 1234567890_000;
  const step = matchStep(secret, codeNow(secret, at), 0, at)!;
  assert.equal(matchStep(secret, codeNow(secret, at), step, at), null);
  assert.notEqual(matchStep(secret, codeNow(secret, at - 30_000), 0, at), null);
  assert.equal(matchStep(secret, codeNow(secret, at - 90_000), 0, at), null);
  for (const bad of ['', '12345', 'abcdef']) assert.equal(matchStep(secret, bad, 0, at), null);
});

test('the setup link is encoded', () => {
  assert.equal(otpLink('ABC', 'أ ب', 'x@y.com').includes(' '), false);
});
