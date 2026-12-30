import { closeAllSheets } from './sheets.ts';

export const SIGN_OUT_REASONS = ['signedOut', 'idle', 'expired', 'revoked', 'disabled', 'ended'] as const;
export type SignOutReason = (typeof SIGN_OUT_REASONS)[number];

let leave: (reason: SignOutReason) => void = () => undefined;
let out = false;
let turn = 0;

export const onSignOut = (fn: (reason: SignOutReason) => void) => { leave = fn; };
export const sessionTurn = () => turn;
export const resumeSession = () => {
  out = false;
  turn += 1;
};

export function signOut(reason: SignOutReason | (string & {}), sentIn = turn) {
  if (out || sentIn !== turn) return;
  out = true;
  closeAllSheets();
  leave(SIGN_OUT_REASONS.find((known) => known === reason) ?? 'ended');
}
