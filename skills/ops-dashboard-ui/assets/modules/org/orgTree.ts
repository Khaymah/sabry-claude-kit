export interface Placed {
  id: string;
  level: number;
  boss: string | null;
  active: boolean;
}

export interface OrgNode<T extends Placed> {
  user: T;
  children: Array<OrgNode<T>>;
}

export function parentOf<T extends Placed>(users: T[], user: T): T | undefined {
  if (user.level === 0) return undefined;
  return users.find((u) => u.id === user.boss && u.id !== user.id) ?? users.find((u) => u.level === 0 && u.id !== user.id);
}

export function buildTree<T extends Placed>(users: T[]): Array<OrgNode<T>> {
  const nodes = new Map(users.map((u) => [u.id, { user: u, children: [] as Array<OrgNode<T>> }]));
  const roots: Array<OrgNode<T>> = [];
  users.forEach((u) => {
    const parent = parentOf(users, u);
    if (parent) nodes.get(parent.id)!.children.push(nodes.get(u.id)!);
    else roots.push(nodes.get(u.id)!);
  });
  return roots;
}

export function teamOf<T extends Placed>(users: T[], id: string): T[] {
  const direct = users.filter((u) => parentOf(users, u)?.id === id);
  return [...direct, ...direct.flatMap((u) => teamOf(users, u.id))];
}

export function canPlace<T extends Placed>(users: T[], user: T, target: T): boolean {
  return user.level > 1 && target.active && target.id !== user.id && target.level === user.level - 1 && parentOf(users, user)?.id !== target.id;
}

export interface Zone { id: string; left: number; right: number; top: number; bottom: number }

export function nearestZone(zones: Zone[], x: number, y: number, reach = 90): string | null {
  let best: { id: string; far: number; size: number } | null = null;
  for (const z of zones) {
    const far = Math.hypot(Math.max(z.left - x, 0, x - z.right), Math.max(z.top - y, 0, y - z.bottom));
    const size = (z.right - z.left) * (z.bottom - z.top);
    if (far <= reach && (!best || far < best.far || (far === best.far && size < best.size))) best = { id: z.id, far, size };
  }
  return best?.id ?? null;
}
