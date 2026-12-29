import { getPeople } from '@/app/directory';

export type Period = 'week' | 'month' | 'quarter';
export interface Insights {
  tiles: { done: number; doneBefore: number; value: number; valueBefore: number; rate: number; rateBefore: number; hours: number; hoursBefore: number };
  days: Array<{ at: number; value: number }>;
  funnel: Array<{ id: 'received' | 'answered' | 'visited' | 'agreed' | 'finished'; value: number }>;
  people: Array<{ id: string; done: number; target: number; value: number }>;
  reasons: Array<{ id: 'price' | 'time' | 'elsewhere' | 'postponed'; value: number }>;
}

const SIZE: Record<Period, number> = { week: 1, month: 4, quarter: 12 };

export async function getInsights(period: Period, dept: string): Promise<Insights> {
  await new Promise((resolve) => setTimeout(resolve, 400));
  const k = SIZE[period];
  const team = getPeople().filter((p) => p.level === 3 && (!dept || p.dept === dept));
  const people = team.map((p, i) => ({ id: p.id, done: (9 - (i % 5)) * k + (i % 3), target: 8 * k, value: (9 - (i % 5)) * k * 1450 })).sort((a, b) => b.done / b.target - a.done / a.target);
  const done = people.reduce((sum, p) => sum + p.done, 0);
  const value = people.reduce((sum, p) => sum + p.value, 0);
  const columns = period === 'week' ? 7 : period === 'month' ? 4 : 12;
  const step = period === 'week' ? 86_400_000 : 7 * 86_400_000;
  return {
    tiles: { done, doneBefore: Math.round(done * 0.88), value, valueBefore: Math.round(value * 0.93), rate: 41, rateBefore: 44, hours: 5.4, hoursBefore: 6.8 },
    days: Array.from({ length: columns }, (_, i) => ({ at: Date.now() - (columns - 1 - i) * step, value: Math.round((done / columns) * (0.7 + ((i * 5) % 7) / 10)) })),
    funnel: [{ id: 'received', value: Math.round(done * 2.4) }, { id: 'answered', value: Math.round(done * 2.1) }, { id: 'visited', value: Math.round(done * 1.5) }, { id: 'agreed', value: Math.round(done * 1.15) }, { id: 'finished', value: done }],
    people,
    reasons: [{ id: 'price', value: 7 * k }, { id: 'time', value: 4 * k }, { id: 'elsewhere', value: 3 * k }, { id: 'postponed', value: 2 * k }],
  };
}
