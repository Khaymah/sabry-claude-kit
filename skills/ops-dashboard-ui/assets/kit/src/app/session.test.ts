import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { onSignOut, resumeSession, sessionTurn, signOut, SIGN_OUT_REASONS } from './session.ts';

let said: string[] = [];
onSignOut((reason) => said.push(reason));
beforeEach(() => {
  said = [];
  resumeSession();
});

test('every listed reason reaches the sign-in screen as it is', () => {
  for (const reason of SIGN_OUT_REASONS) {
    resumeSession();
    signOut(reason);
  }
  assert.deepEqual(said, [...SIGN_OUT_REASONS]);
});

test('a missing or unknown reason becomes ended', () => {
  for (const reason of ['session_timeout', '', 'ended']) {
    resumeSession();
    signOut(reason);
  }
  assert.deepEqual(said, ['ended', 'ended', 'ended']);
});

test('a late 401 does not replace the reason of someone already signed out', () => {
  signOut('signedOut');
  signOut('expired');
  signOut('revoked');
  assert.deepEqual(said, ['signedOut']);
  resumeSession();
  signOut('revoked');
  assert.deepEqual(said, ['signedOut', 'revoked']);
});

test('a 401 for a request of an earlier sign-in leaves the new session alone', () => {
  const sentIn = sessionTurn();
  signOut('expired', sentIn);
  resumeSession();
  signOut('revoked', sentIn);
  assert.deepEqual(said, ['expired']);
  signOut('revoked', sessionTurn());
  assert.deepEqual(said, ['expired', 'revoked']);
});
