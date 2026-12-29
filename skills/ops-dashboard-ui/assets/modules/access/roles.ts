export interface Role { id: string; name?: string; custom?: boolean; pages: string[] | null; perms: string[] }

export const PERMS: Array<{ id: string; perms: string[] }> = [
  { id: 'work', perms: ['requests.create', 'requests.delete', 'data.export', 'data.import'] },
  { id: 'people', perms: ['people.edit', 'rules.edit'] },
  { id: 'system', perms: ['trash.restore', 'access.edit'] },
];
export const ALL_PERMS = PERMS.flatMap((g) => g.perms);
export const OWNER = 'owner';

export const FIRST_ROLES: Role[] = [
  { id: OWNER, pages: null, perms: ALL_PERMS },
  { id: 'manager', pages: null, perms: ALL_PERMS.filter((p) => p !== 'access.edit') },
  { id: 'lead', pages: ['overview', 'records', 'requests', 'calendar', 'insights', 'team', 'rules', 'help', 'news'], perms: ['requests.create', 'requests.delete', 'data.export'] },
  { id: 'finance', pages: ['overview', 'records', 'calendar', 'insights', 'team', 'data', 'rules', 'help', 'news'], perms: ['data.export', 'data.import'] },
  { id: 'member', pages: ['overview', 'requests', 'calendar', 'rules', 'help', 'news'], perms: ['requests.create'] },
];

export const roleOf = (roles: Role[], id: string): Role => roles.find((r) => r.id === id) ?? roles.find((r) => r.id === 'member')!;

export function grantsOf(roles: Role[], id: string): { pages: string[] | null; perms: string[] | null } {
  if (id === OWNER) return { pages: null, perms: null };
  const role = roleOf(roles, id);
  const guarded = role.pages?.filter((page) => page !== 'access' || role.perms.includes('access.edit'));
  return { pages: guarded ?? null, perms: role.perms };
}

export function nameProblem(names: string[], value: string): 'short' | 'taken' | null {
  const text = value.trim();
  if (text.length < 2) return 'short';
  return names.some((n) => n.trim().toLowerCase() === text.toLowerCase()) ? 'taken' : null;
}
