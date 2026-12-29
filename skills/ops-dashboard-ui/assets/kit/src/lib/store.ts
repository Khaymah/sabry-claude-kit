import { useSyncExternalStore } from 'react';

export interface Store<T extends object> {
  get: () => T;
  set: (change: Partial<T> | ((now: T) => Partial<T>)) => void;
  use: () => T;
  subscribe: (fn: () => void) => () => void;
}

export interface SharedStore {
  get: () => object;
  apply: (next: object) => void;
  local: string[];
}

type Watcher = (name: string, before: object, after: object) => void;

const shared = new Map<string, SharedStore>();
const watchers = new Set<Watcher>();

export const sharedStores: ReadonlyMap<string, SharedStore> = shared;

export function watchStores(fn: Watcher) {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

export function createStore<T extends object>(initial: T, share?: { name: string; local?: Array<keyof T & string> }): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  const commit = (change: Partial<T>) => {
    const before = state;
    state = { ...state, ...change };
    listeners.forEach((fn) => fn());
    return before;
  };
  if (share) shared.set(share.name, { get: () => state, apply: (next) => void commit(next as Partial<T>), local: share.local ?? [] });
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  };
  const get = () => state;
  return {
    get,
    subscribe,
    set: (change) => {
      const before = commit(typeof change === 'function' ? change(state) : change);
      if (share) watchers.forEach((fn) => fn(share.name, before, state));
    },
    use: () => useSyncExternalStore(subscribe, get),
  };
}

let last = 0;
export const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(last += 1)}${Math.random().toString(36).slice(2, 5)}`;
