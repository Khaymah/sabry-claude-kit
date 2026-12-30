import { useToday } from '@/lib/useNow';
import { useAddress } from './address';
import { matcherOf, readConditions, type Filtered } from './conditions';

export function useMatch<T>(table: string, columns: Array<Filtered<T>>) {
  const { value } = useAddress(`where.${table}`);
  const now = useToday();
  const { conditions } = readConditions(columns, value);
  return { active: conditions.length > 0, match: matcherOf(columns, conditions, now) };
}

export function withoutColumn(raw: string, column: string): string {
  try {
    const kept = (JSON.parse(raw) as unknown[]).filter((entry) => !(Array.isArray(entry) && entry[0] === column));
    return kept.length ? JSON.stringify(kept) : '';
  } catch {
    return raw;
  }
}
