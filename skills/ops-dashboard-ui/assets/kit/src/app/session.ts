import { closeAllSheets } from './sheets';

let leave: () => void = () => undefined;

export const onSignOut = (fn: () => void) => { leave = fn; };

export function signOut() {
  closeAllSheets();
  leave();
}
