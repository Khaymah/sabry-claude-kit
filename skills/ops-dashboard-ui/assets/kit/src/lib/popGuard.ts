interface PopGuard {
  holds: () => boolean;
  rearm: () => void;
}

const guards: PopGuard[] = [];

export function guardPop(guard: PopGuard) {
  guards.push(guard);
  return () => void guards.splice(guards.indexOf(guard), 1);
}

export const popHeld = () => guards.some((guard) => guard.holds());
export const rearmGuards = () => guards.forEach((guard) => guard.rearm());
