import { draftOf, operatorsOf, readDraft, writeConditions, type Condition, type ConditionKind, type Draft, type Problem } from './conditions.ts';

export interface Judged {
  list: Draft[];
  problemAt: number;
  problem: Problem | null;
  ready: Condition[] | null;
  dirty: boolean;
}

export function knownBy(kindOf: (column: string) => ConditionKind | undefined) {
  return ({ column, op }: Condition | Draft) => {
    const kind = kindOf(column);
    return Boolean(kind && operatorsOf(kind).includes(op));
  };
}

export function judgeDraft(draft: Draft[] | null, applied: Condition[], kindOf: (column: string) => ConditionKind | undefined): Judged {
  const known = knownBy(kindOf);
  const list = (draft ?? applied.map((c, i) => draftOf(i + 1, c))).filter(known);
  const read = list.map((d) => readDraft(kindOf(d.column)!, d));
  const problemAt = read.findIndex((x) => typeof x === 'string');
  const found = read[problemAt];
  const ready = problemAt < 0 ? (read as Condition[]) : null;
  const dirty = draft !== null && (ready ? writeConditions(ready) !== writeConditions(applied.filter(known)) : true);
  return { list, problemAt, problem: typeof found === 'string' ? found : null, ready, dirty };
}

export const draftOnOpen = (draft: Draft[] | null, judged: Judged): Draft[] | null => (judged.dirty ? draft : null);

export function keptSelection<T>(selected: ReadonlySet<string>, rows: T[], rowKey: (row: T) => string, matches: (row: T) => boolean, remote: boolean) {
  const kept = remote ? new Set<string>() : new Set(rows.filter(matches).map(rowKey).filter((key) => selected.has(key)));
  return { kept, dropped: selected.size - kept.size };
}

export const claim = (ids: string[], id: string) => [...ids, id];
export const release = (ids: string[], id: string) => ids.filter((x) => x !== id);
export const firstClaim = (ids: string[]): string | undefined => ids[0];

export function liveSearch(hash: string, search: string): string {
  if (!hash.startsWith('#/')) return search;
  return hash.includes('?') ? hash.slice(hash.indexOf('?')) : '';
}

export function writeSearch(search: string, name: string, value: string): URLSearchParams {
  const next = new URLSearchParams(search);
  if (value) next.set(name, value);
  else next.delete(name);
  return next;
}

export interface CountAnswer {
  asked: string;
  count: number | null;
}

export function countState(answer: CountAnswer | null, asked: string | null) {
  const current = answer && answer.asked === asked ? answer : null;
  return { count: current?.count ?? null, failed: current !== null && current.count === null };
}
