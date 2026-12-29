import type { ServiceRequest } from './types';

export const SELECTS = ['team', 'owner', 'channel', 'priority', 'tier'] as const;
export const MULTI = ['city', 'service'] as const;
export const RANGES = ['budget', 'deposit'] as const;
export const FILTER_KEYS: string[] = [...SELECTS, ...MULTI, ...RANGES.flatMap((r) => [`${r}Min`, `${r}Max`]), 'from', 'to'];
export type Filters = Record<string, string>;

const DAY = 86_400_000;
const dayAt = (value: string) => new Date(`${value}T00:00`).getTime();
const oneOf = (values: string[], wanted?: string) => !wanted || wanted.split(',').some((x) => values.includes(x));
const inRange = (value: number | null, min?: string, max?: string) => (!min && !max) || (value !== null && (!min || value >= Number(min)) && (!max || value <= Number(max)));

export interface Lookups {
  tierOf: (score: number) => string;
  teamOf: (owner: string | null) => string[];
}

export function matches(row: ServiceRequest, f: Filters, look: Lookups): boolean {
  return (
    (!f.team || look.teamOf(row.owner).includes(f.team)) &&
    (!f.owner || (row.owner ?? 'none') === f.owner) &&
    (!f.channel || row.channel === f.channel) &&
    (!f.priority || row.priority === f.priority) &&
    (!f.tier || look.tierOf(row.score) === f.tier) &&
    oneOf([row.city], f.city) &&
    oneOf(row.services, f.service) &&
    RANGES.every((key) => inRange(row[key], f[`${key}Min`], f[`${key}Max`])) &&
    (!f.from || row.created >= dayAt(f.from)) &&
    (!f.to || row.created < dayAt(f.to) + DAY)
  );
}

export function inTime(row: ServiceRequest, time: string, now: number): boolean {
  if (!time) return true;
  if (row.due === null) return false;
  return time === 'late' ? row.due < now : row.due >= now && row.due - now <= Number(time) * DAY;
}

export function nextBucket(at: number | null, now: number): { rank: number; id: string } {
  if (at === null) return { rank: 9, id: 'none' };
  if (at < now) return { rank: 0, id: 'late' };
  const end = new Date(now);
  end.setHours(24, 0, 0, 0);
  if (at < end.getTime()) return { rank: 1, id: 'today' };
  if (at < end.getTime() + DAY) return { rank: 2, id: 'tomorrow' };
  return at < now + 7 * DAY ? { rank: 3, id: 'week' } : { rank: 4, id: 'later' };
}
