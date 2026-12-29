export type Patch = { all: unknown } | { put: Array<{ id: string }>; head: string[]; drop: string[] };

const listed = (value: unknown): value is Array<{ id: string }> => Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === 'object' && x !== null && typeof (x as { id?: unknown }).id === 'string');

export function diff(before: unknown, after: unknown): Patch {
  if (!listed(before) || !Array.isArray(after) || (after.length > 0 && !listed(after))) return { all: after };
  const next = after as Array<{ id: string }>;
  const old = new Map(before.map((x) => [x.id, x]));
  const kept = new Set(next.map((x) => x.id));
  const firstOld = next.findIndex((x) => old.has(x.id));
  return {
    put: next.filter((x) => old.get(x.id) !== x),
    head: next.slice(0, firstOld < 0 ? 0 : firstOld).map((x) => x.id),
    drop: before.filter((x) => !kept.has(x.id)).map((x) => x.id),
  };
}

export function merge(current: unknown, patch: Patch): unknown {
  if ('all' in patch) return patch.all;
  const list = (Array.isArray(current) ? current : []) as Array<{ id: string }>;
  const put = new Map(patch.put.map((x) => [x.id, x]));
  const gone = new Set(patch.drop);
  const known = new Set(list.map((x) => x.id));
  const fresh = patch.put.filter((x) => !known.has(x.id));
  const front = new Set(patch.head);
  const middle = list.filter((x) => !gone.has(x.id)).map((x) => put.get(x.id) ?? x);
  return [...fresh.filter((x) => front.has(x.id)), ...middle, ...fresh.filter((x) => !front.has(x.id))];
}

export const IDLE_MS = 120_000;
export interface Editor { tab: string; user: string; edit: string | null; since: number; touched: number }

export function holderOf(editors: Editor[], record: string, now: number): Editor | null {
  const on = editors.filter((e) => e.edit === record);
  const awake = on.filter((e) => now - e.touched < IDLE_MS);
  return [...(awake.length ? awake : on)].sort((a, b) => a.since - b.since || (a.tab < b.tab ? -1 : 1))[0] ?? null;
}
