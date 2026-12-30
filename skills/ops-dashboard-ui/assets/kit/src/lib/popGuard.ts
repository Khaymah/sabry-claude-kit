interface PopGuard {
  holds: () => boolean;
  rearm: () => void;
}

const guards: PopGuard[] = [];

export function guardPop(guard: PopGuard) {
  guards.push(guard);
  return () => void guards.splice(guards.indexOf(guard), 1);
}

export const popHeld = () => guards.findLast((guard) => guard.holds()) !== undefined;
export const rearmGuards = () => guards.forEach((guard) => guard.rearm());
