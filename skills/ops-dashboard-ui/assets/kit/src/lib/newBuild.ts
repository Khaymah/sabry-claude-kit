import { createStore } from './store.ts';

const build = createStore<{ first: string | null; changed: boolean }>({ first: null, changed: false });

export const useNewBuild = () => build.use().changed;
export const hasNewBuild = () => build.get().changed;

export function noteBuild(seen: unknown) {
  if (typeof seen !== 'string' || !seen) return;
  const { first } = build.get();
  if (first === null) build.set({ first: seen });
  else if (first !== seen) build.set({ changed: true });
}
