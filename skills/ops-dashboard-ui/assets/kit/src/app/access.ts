import { createStore } from '@/lib/store';

interface Grants {
  pages: string[] | null;
  perms: string[] | null;
}

const grants = createStore<Grants>({ pages: null, perms: null });
const allowed = (list: string[] | null, id: string) => !list || list.includes(id);

export const setGrants = (next: Grants) => grants.set(next);
export const can = (perm: string) => allowed(grants.get().perms, perm);

export function useAccess() {
  const { pages, perms } = grants.use();
  return { sees: (page: string) => allowed(pages, page), can: (perm: string) => allowed(perms, perm) };
}
