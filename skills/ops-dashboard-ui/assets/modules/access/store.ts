import { getPeople, me, patchPerson, signInAs, type Person } from '@/app/directory';
import { SIGN_OUT_REASONS, onSignOut, resumeSession, type SignOutReason } from '@/app/session';
import { moveToTrash, whenRestored } from '@/app/trash';
import { DAY, HOUR, say } from '@/lib/sample';
import { createStore, newId } from '@/lib/store';
import { entryProblem, ipAllowed, type EntryProblem } from './networks';
import { FIRST_ROLES, OWNER, type Role } from './roles';
import { matchStep, toBase32 } from './totp';

export type GateView = { view: 'login'; start?: string; reason?: SignOutReason } | { view: 'forgot'; start?: string } | { view: 'code' | 'enroll' | 'reset' | 'invite'; user: string };
export interface Session { id: string; device: string; place: string; at: number }
interface TwoStep { secret: string; codes: string[]; step: number }
interface State {
  roles: Role[];
  ip: { on: boolean; networks: Array<{ id: string; label: string; entry: string }>; roles: string[]; free: string[] };
  must: string[];
  twoStep: Record<string, TwoStep>;
  known: Record<string, string>;
  sessions: Record<string, Session[]>;
  gate: GateView | null;
  outside: boolean;
}

const OFFICE = '203.0.113.10';
const ELSEWHERE = '198.51.100.24';

function firstGate(): GateView | null {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('gate') as GateView['view'] | null;
  if (!view) return null;
  if (view === 'login') return { view, reason: SIGN_OUT_REASONS.find((r) => r === params.get('reason')) };
  return view === 'forgot' ? { view } : { view, user: params.get('user') ?? 'u16' };
}

const store = createStore<State>({
  roles: FIRST_ROLES,
  ip: { on: false, networks: [{ id: 'n1', label: say('Head office', 'المقر الرئيسي'), entry: '203.0.113.0/24' }], roles: ['finance'], free: [] },
  must: ['finance'],
  twoStep: {},
  known: {},
  sessions: { u1: [{ id: 's1', device: 'Chrome · Windows', place: OFFICE, at: Date.now() - 3 * HOUR }, { id: 's2', device: 'Safari · iPhone', place: ELSEWHERE, at: Date.now() - 2 * DAY }] },
  gate: firstGate(),
  outside: false,
}, { name: 'access', local: ['gate', 'outside', 'twoStep', 'known', 'sessions'] });

export const useSecurity = store.use;
export const onSecurity = store.subscribe;
export const getSecurity = store.get;

export const openGate = (gate: GateView) => store.set({ gate });
export function enter(user: Person) {
  signInAs(user.id);
  resumeSession();
  store.set({ gate: null });
}
onSignOut((reason) => openGate({ view: 'login', reason }));

export const addressNow = () => (store.get().outside ? ELSEWHERE : OFFICE);
export const setOutside = (outside: boolean) => store.set({ outside });
export const passwordFits = (id: string, value: string) => (store.get().known[id] === undefined ? value.length >= 8 : store.get().known[id] === value);
export const setPassword = (id: string, value: string) => store.set((s) => ({ known: { ...s.known, [id]: value } }));
export const acceptInvite = (id: string, username: string) => patchPerson(id, { username, invited: false });

export function networkBlocks(user: Person): boolean {
  const { ip } = store.get();
  if (!ip.on || user.role === OWNER || !ip.roles.includes(user.role) || ip.free.includes(user.id)) return false;
  return !ipAllowed(addressNow(), ip.networks.map((n) => n.entry));
}

const lockedOut = (ip: State['ip']) => ip.on && me().role !== OWNER && ip.roles.includes(me().role) && !ip.free.includes(me().id) && !ipAllowed(addressNow(), ip.networks.map((n) => n.entry));
export function changeIp(change: Partial<State['ip']>): 'empty' | 'you' | null {
  const ip = { ...store.get().ip, ...change };
  if (ip.on && !ip.networks.length) return 'empty';
  if (lockedOut(ip)) return 'you';
  store.set({ ip });
  return null;
}
export function addNetwork(label: string, entry: string): EntryProblem | null {
  const { ip } = store.get();
  const problem = entryProblem(entry, ip.networks.map((n) => n.entry));
  if (!problem) store.set({ ip: { ...ip, networks: [...ip.networks, { id: newId('n'), label: label.trim(), entry: entry.trim() }] } });
  return problem;
}

const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));
export const newSecret = () => toBase32(random(20));
export const newCodes = () => Array.from({ length: 8 }, () => Array.from(random(4), (b) => b.toString(16).padStart(2, '0')).join('').replace(/(.{4})/, '$1-'));
export const enableTwoStep = (id: string, value: TwoStep) => store.set((s) => ({ twoStep: { ...s.twoStep, [id]: value } }));
export const disableTwoStep = (id: string) => store.set((s) => ({ twoStep: Object.fromEntries(Object.entries(s.twoStep).filter(([key]) => key !== id)) }));
export const secondStep = (user: Person): 'code' | 'enroll' | null => (store.get().twoStep[user.id] ? 'code' : store.get().must.includes(user.role) ? 'enroll' : null);
export function passSecond(id: string, value: string): boolean {
  const now = store.get().twoStep[id];
  if (!now) return false;
  const step = matchStep(now.secret, value, now.step);
  const code = value.trim().toLowerCase();
  if (step === null && !now.codes.includes(code)) return false;
  enableTwoStep(id, step === null ? { ...now, codes: now.codes.filter((c) => c !== code) } : { ...now, step });
  return true;
}
export const setMust = (role: string, on: boolean) => store.set((s) => ({ must: on ? [...s.must, role] : s.must.filter((x) => x !== role) }));
export const endSessions = (user: string, id?: string) => store.set((s) => ({ sessions: { ...s.sessions, [user]: id ? (s.sessions[user] ?? []).filter((x) => x.id !== id) : [] } }));

export const saveRole = (role: Role) => store.set((s) => ({ roles: s.roles.some((r) => r.id === role.id) ? s.roles.map((r) => (r.id === role.id ? role : r)) : [...s.roles, role] }));
export function removeRole(role: Role): () => void {
  const holders = getPeople().filter((p) => p.role === role.id).map((p) => p.id);
  holders.forEach((id) => patchPerson(id, { role: 'member' }));
  store.set((s) => ({ roles: s.roles.filter((r) => r.id !== role.id) }));
  return moveToTrash('role', [{ name: role.name ?? role.id, data: { role, holders } }]);
}
whenRestored<{ role: Role; holders: string[] }>('role', ({ role, holders }) => {
  saveRole(role);
  holders.forEach((id) => patchPerson(id, { role: role.id }));
});
