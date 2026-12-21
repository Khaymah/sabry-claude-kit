import { RECORD_OWNERS, recordsSnapshot } from '@/pages/records/mockApi';

const DAY = 86_400_000;

export interface Overview {
  asOf: string;
  needs: { new: number; blocked: number; stale: number; active: number; blockedAmount: number; blockedShare: number; oldestNewDays: number };
  month: {
    created: { value: number; previous: number };
    closed: { value: number; previous: number };
    closedAmount: number;
    openAmount: number;
    avgAmount: number;
    avgOpenAgeDays: number;
    openCount: number;
  };
  weekly: Array<{ week: string; created: number; amount: number }>;
  byOwner: Array<{ owner: string; amount: number; open: number }>;
  recent: Array<{ id: string; name: string; owner: string; amount: number; createdAt: string }>;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function getOverview(): Promise<Overview> {
  await wait(500);
  const rows = recordsSnapshot();
  const asOf = rows.reduce((max, row) => (row.createdAt > max ? row.createdAt : max), '');
  const now = Date.parse(asOf);
  const age = (date: string) => Math.floor((now - Date.parse(date)) / DAY);
  const monthStart = asOf.slice(0, 7);
  const previousMonth = new Date(Date.UTC(Number(asOf.slice(0, 4)), Number(asOf.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);

  const needs = { new: 0, blocked: 0, stale: 0, active: 0, blockedAmount: 0, blockedShare: 0, oldestNewDays: 0 };
  const month = { created: { value: 0, previous: 0 }, closed: { value: 0, previous: 0 }, closedAmount: 0, openAmount: 0, avgAmount: 0, avgOpenAgeDays: 0, openCount: 0 };
  const owners = new Map(RECORD_OWNERS.map((owner) => [owner, { owner, amount: 0, open: 0 }]));
  const weeks = Array.from({ length: 12 }, (_, i) => ({ week: new Date(now - (11 - i) * 7 * DAY).toISOString().slice(5, 10), created: 0, amount: 0 }));
  let open = 0;
  let openAge = 0;
  let total = 0;

  for (const row of rows) {
    const ym = row.createdAt.slice(0, 7);
    const days = age(row.createdAt);
    total += row.amount;
    if (row.status === 'new') {
      needs.new += 1;
      needs.oldestNewDays = Math.max(needs.oldestNewDays, days);
    }
    if (row.status === 'active') needs.active += 1;
    if (row.status === 'blocked') {
      needs.blocked += 1;
      needs.blockedAmount += row.amount;
    }
    if (row.status === 'active' && days > 60) needs.stale += 1;
    if (ym === monthStart) month.created.value += 1;
    if (ym === previousMonth) month.created.previous += 1;
    if (row.status === 'done' && ym === monthStart) {
      month.closed.value += 1;
      month.closedAmount += row.amount;
    }
    if (row.status === 'done' && ym === previousMonth) month.closed.previous += 1;
    if (row.status !== 'done') {
      open += 1;
      openAge += days;
      month.openAmount += row.amount;
      owners.get(row.owner)!.open += 1;
    }
    owners.get(row.owner)!.amount += row.amount;
    const bucket = 11 - Math.floor(days / 7);
    if (bucket >= 0) {
      weeks[bucket]!.created += 1;
      weeks[bucket]!.amount += row.amount;
    }
  }

  month.avgAmount = rows.length ? Math.round(total / rows.length) : 0;
  needs.blockedShare = rows.length ? needs.blocked / rows.length : 0;
  month.avgOpenAgeDays = open ? Math.round(openAge / open) : 0;
  month.openCount = open;

  const recent = [...rows]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    .slice(0, RECORD_OWNERS.length)
    .map(({ id, name, owner, amount, createdAt }) => ({ id, name, owner, amount, createdAt }));

  return { asOf, needs, month, weekly: weeks, byOwner: [...owners.values()].sort((a, b) => b.amount - a.amount), recent };
}
