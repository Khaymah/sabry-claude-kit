export interface RuleBlock { id: string; kind: 'text' | 'list' | 'table' | 'note'; text?: string; items?: string[]; head?: string[]; rows?: string[][] }
export interface RuleInput { title: string; depts: string[]; blocks: RuleBlock[]; ack: boolean }
export interface Rule extends RuleInput { id: string; state: 'draft' | 'live'; version: number; at: number; by: string; acks: Record<string, number>; history: Array<{ version: number; at: number; by: string; note: string }> }
export interface Change { publish: boolean; note: string; again: boolean; by: string; at: number; id: string }

export function nextVersion(old: Rule | null, input: RuleInput, { publish, note, again, by, at, id }: Change): Rule {
  const version = (old?.version ?? 0) + (publish ? 1 : 0);
  const kept = again || !old ? {} : Object.fromEntries(Object.entries(old.acks).map(([user, v]) => [user, v === old.version ? version : v]));
  return {
    ...input, id: old?.id ?? id, at, by, version,
    state: publish ? 'live' : 'draft',
    acks: publish ? kept : old?.acks ?? {},
    history: publish ? [{ version, at, by, note }, ...(old?.history ?? [])] : old?.history ?? [],
  };
}

export const hasContent = (b: RuleBlock) => Boolean(b.text?.trim() || b.items?.some((x) => x.trim()) || b.rows?.flat().some((x) => x.trim()));
export const wordsOf = (r: Rule) => [r.title, ...r.blocks.flatMap((b) => [b.text ?? '', ...(b.items ?? []), ...(b.head ?? []), ...(b.rows ?? []).flat()])].join(' ').toLowerCase();
export const fillValues = (text: string, values: Record<string, string>): Array<{ text: string; live: boolean }> =>
  text.split(/(\{[^{}]+\})/).filter(Boolean).map((part) => {
    const value = part.startsWith('{') ? values[part.slice(1, -1)] : undefined;
    return value === undefined ? { text: part, live: false } : { text: value, live: true };
  });
