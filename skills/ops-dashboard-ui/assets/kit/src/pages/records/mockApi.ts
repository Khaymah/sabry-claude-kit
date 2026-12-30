import { answer } from '@/app/mockServer';
import { foldText, matcherOf, type Condition, type ColumnFilter } from '@/components/smart';

export type RecordStatus = 'new' | 'active' | 'done' | 'blocked';

export interface RecordRow {
  id: string;
  name: string;
  phone: string;
  owner: string;
  status: RecordStatus;
  amount: number;
  createdAt: string;
}

export type RecordGroup = 'status' | 'owner';

export interface ListQuery {
  page: number;
  limit: number;
  sortKey?: keyof RecordRow;
  sortDir: 'ASC' | 'DESC';
  group: RecordGroup | null;
  search: string;
  status: RecordStatus | 'all';
  owner: string;
  from: string;
  to: string;
  conditions?: Condition[];
}

export interface ListResult {
  rows: RecordRow[];
  total: number;
  counts: Record<RecordStatus | 'all', number>;
  stats: { openAmount: number; blockedAmount: number; oldestNewDays: number | null };
  groups: Record<string, number>;
  totals: { records: number; amount: number; blocked: number };
  groupSums: Record<string, { amount: number }>;
}

const STATUSES: RecordStatus[] = ['new', 'active', 'done', 'blocked'];
const OWNERS = ['Mona', 'Omar', 'Sara', 'Youssef'];
const START = Date.now() - 346 * 0.9 * 86_400_000;

const db: RecordRow[] = Array.from({ length: 347 }, (_, i) => ({
  id: String(1000 + i),
  name: `Record ${1000 + i}`,
  phone: `+2010${String(10_000_000 + i * 7919).slice(0, 8)}`,
  owner: OWNERS[i % OWNERS.length]!,
  status: STATUSES[(i * 7 + Math.floor(i / 4)) % STATUSES.length]!,
  amount: ((i * 1237) % 50_000) + 150,
  createdAt: new Date(START + i * 86_400_000 * 0.9).toISOString().slice(0, 10),
})).reverse();

const field = (id: string, of: keyof RecordRow, kind: ColumnFilter<RecordRow>['kind']) => ({
  id,
  value: (row: RecordRow) => row[of],
  filter: (kind === 'choice' ? { kind, options: [] } : { kind }) as ColumnFilter<RecordRow>,
});
const FIELDS = [field('name', 'name', 'text'), field('phone', 'phone', 'text'), field('owner', 'owner', 'choice'), field('status', 'status', 'choice'), field('amount', 'amount', 'number'), field('created', 'createdAt', 'date')];

export async function listRecords(query: ListQuery): Promise<ListResult> {
  await answer(450);
  const needle = foldText(query.search);
  const meets = matcherOf(FIELDS, query.conditions ?? [], Date.now());
  const base = db.filter(
    (row) =>
      meets(row) &&
      (!needle || foldText(row.name).includes(needle) || foldText(row.phone).includes(needle)) &&
      (!query.owner || row.owner === query.owner) &&
      (!query.from || row.createdAt >= query.from) &&
      (!query.to || row.createdAt <= query.to),
  );
  const counts = { all: base.length, new: 0, active: 0, done: 0, blocked: 0 };
  const stats = { openAmount: 0, blockedAmount: 0, oldestNewDays: null as number | null };
  let oldestNew = '';
  for (const row of base) {
    counts[row.status] += 1;
    if (row.status !== 'done') stats.openAmount += row.amount;
    if (row.status === 'blocked') stats.blockedAmount += row.amount;
    if (row.status === 'new' && (!oldestNew || row.createdAt < oldestNew)) oldestNew = row.createdAt;
  }
  if (oldestNew) stats.oldestNewDays = Math.max(0, Math.floor((Date.now() - Date.parse(oldestNew)) / 86_400_000));
  const filtered = query.status === 'all' ? base : base.filter((row) => row.status === query.status);
  const dir = query.sortDir === 'ASC' ? 1 : -1;
  const { group } = query;
  const place = (row: RecordRow) => (group === 'status' ? STATUSES.indexOf(row.status) : group === 'owner' ? OWNERS.indexOf(row.owner) : 0);
  const { sortKey } = query;
  const by = (a: RecordRow, b: RecordRow) => (!sortKey ? 0 : a[sortKey] > b[sortKey] ? dir : a[sortKey] < b[sortKey] ? -dir : 0);
  const sorted = [...filtered].sort((a, b) => place(a) - place(b) || by(a, b));
  const groups: Record<string, number> = {};
  const groupSums: Record<string, { amount: number }> = {};
  if (group) {
    for (const row of filtered) {
      groups[row[group]] = (groups[row[group]] ?? 0) + 1;
      (groupSums[row[group]] ??= { amount: 0 }).amount += row.amount;
    }
  }
  const totals = { records: filtered.length, amount: filtered.reduce((sum, row) => sum + row.amount, 0), blocked: filtered.filter((row) => row.status === 'blocked').length };
  const start = (query.page - 1) * query.limit;
  return { rows: sorted.slice(start, start + query.limit), total: filtered.length, counts, stats, groups, totals, groupSums };
}

export async function updateStatus(ids: string[], status: RecordStatus): Promise<{ ok: string[]; failed: string[] }> {
  await answer(500);
  const wanted = new Set(ids);
  const ok: string[] = [];
  for (const row of db) {
    if (!wanted.has(row.id)) continue;
    row.status = status;
    ok.push(row.id);
  }
  const done = new Set(ok);
  return { ok, failed: ids.filter((id) => !done.has(id)) };
}

export async function deleteRecords(ids: string[]): Promise<{ ok: string[]; failed: string[] }> {
  await answer(500);
  const wanted = new Set(ids);
  const ok: string[] = [];
  for (let i = db.length - 1; i >= 0; i -= 1) {
    if (!wanted.has(db[i]!.id)) continue;
    ok.push(db[i]!.id);
    db.splice(i, 1);
  }
  const done = new Set(ok);
  return { ok, failed: ids.filter((id) => !done.has(id)) };
}

export async function updateOwners(changes: Array<{ id: string; owner: string }>): Promise<{ ok: string[]; failed: string[] }> {
  await answer(500);
  const ok: string[] = [];
  const failed: string[] = [];
  for (const change of changes) {
    const row = db.find((item) => item.id === change.id);
    if (!row || row.status === 'done' || !OWNERS.includes(change.owner)) failed.push(change.id);
    else {
      row.owner = change.owner;
      ok.push(change.id);
    }
  }
  return { ok, failed };
}

export async function moveRecord(move: { id: string; after: string | null; before: string | null }): Promise<{ ok: string[]; failed: string[] }> {
  await answer(500);
  const has = (id: string | null) => id !== null && db.some((item) => item.id === id);
  const anchor = has(move.after) ? move.after : has(move.before) ? move.before : null;
  const from = db.findIndex((item) => item.id === move.id);
  if (from < 0 || anchor === null) return { ok: [], failed: [move.id] };
  const [row] = db.splice(from, 1);
  const at = db.findIndex((item) => item.id === anchor);
  db.splice(anchor === move.after ? at + 1 : at, 0, row!);
  return { ok: [move.id], failed: [] };
}

export type RecordInput = Pick<RecordRow, 'name' | 'phone' | 'owner' | 'status' | 'amount'>;

export async function createRecord(input: RecordInput): Promise<RecordRow> {
  await answer(400);
  const row = { ...input, id: String(Math.max(999, ...db.map((x) => Number(x.id))) + 1), createdAt: new Date().toISOString().slice(0, 10) };
  db.unshift(row);
  return { ...row };
}

export async function saveRecord(input: RecordInput & { id: string }): Promise<RecordRow> {
  await answer(400);
  const row = db.find((item) => item.id === input.id);
  if (!row) throw new Error('Record not found');
  Object.assign(row, input);
  return { ...row };
}

export const RECORD_OWNERS = OWNERS;
export const RECORD_STATUSES = STATUSES;

export function recordsSnapshot(): readonly RecordRow[] {
  return db;
}
