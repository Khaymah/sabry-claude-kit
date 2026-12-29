import { useEffect, useSyncExternalStore } from 'react';
import { sharedStores, watchStores } from '@/lib/store';
import { diff, holderOf, merge, type Editor, type Patch } from './diff';
import type { Transport } from './transport';

export interface Peer extends Editor { page: string; view: string | null; title: string; seen: number; mate?: boolean }
export type Message =
  | { t: 'here'; peer: Omit<Peer, 'seen'> }
  | { t: 'bye'; tab: string }
  | { t: 'hello'; tab: string }
  | { t: 'state'; to: string; name: string; values: Record<string, unknown> }
  | { t: 'patch'; name: string; patches: Record<string, Patch> };

type Values = Record<string, unknown>;
const BEAT = 2_000;
const GONE = 7_000;
export const TAB = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(36)).join('');

let wire: Transport | null = null;
let mine: Omit<Peer, 'seen'> = { tab: TAB, user: '', page: '', view: null, title: '', edit: null, since: 0, touched: Date.now() };
let others = new Map<string, Peer>();
let snapshot: Peer[] = [];
let synced = false;
const listeners = new Set<() => void>();
const send = (message: Message) => wire?.send(message);

function changed() {
  snapshot = [...others.values()].sort((a, b) => (a.tab < b.tab ? -1 : 1));
  listeners.forEach((fn) => fn());
}
const beat = () => { if (mine.user) send({ t: 'here', peer: mine }); };
const open = (name: string, values: object): Values => Object.fromEntries(Object.entries(values).filter(([key]) => !sharedStores.get(name)?.local.includes(key)));

function hear(message: Message) {
  if (message.t === 'here') {
    others.set(message.peer.tab, { ...message.peer, seen: Date.now() });
    changed();
  } else if (message.t === 'bye') {
    if (others.delete(message.tab)) changed();
  } else if (message.t === 'hello') {
    beat();
    const first = [...others.values()].filter((p) => !p.mate && p.tab !== message.tab).every((p) => TAB < p.tab);
    if (first) sharedStores.forEach((store, name) => send({ t: 'state', to: message.tab, name, values: open(name, store.get()) }));
  } else if (message.t === 'state') {
    if (message.to === TAB && !synced) sharedStores.get(message.name)?.apply(message.values);
  } else {
    const store = sharedStores.get(message.name);
    const now = store?.get() as Values;
    store?.apply(Object.fromEntries(Object.entries(message.patches).map(([key, patch]) => [key, merge(now[key], patch)])));
  }
}

export function startLive(transport: Transport | null) {
  if (!transport || wire) return;
  wire = transport;
  wire.listen(hear);
  watchStores((name, before, after) => {
    const was = before as Values;
    const patches = Object.fromEntries(Object.entries(open(name, after)).filter(([key, value]) => was[key] !== value).map(([key, value]) => [key, diff(was[key], value)]));
    if (Object.keys(patches).length) send({ t: 'patch', name, patches });
  });
  send({ t: 'hello', tab: TAB });
  window.setTimeout(() => { synced = true; }, 1_500);
  window.setInterval(() => {
    beat();
    const now = Date.now();
    const alive = [...others].filter(([, p]) => now - p.seen < GONE);
    if (alive.length !== others.size) others = new Map(alive);
    if (others.size || snapshot.length) changed();
  }, BEAT);
  const touch = () => { mine = { ...mine, touched: Date.now() }; };
  window.addEventListener('input', touch, true);
  window.addEventListener('pointerdown', touch, true);
  window.addEventListener('pagehide', () => send({ t: 'bye', tab: TAB }));
}

export function iAm(change: Partial<Pick<Peer, 'user' | 'page' | 'view' | 'title'>>) {
  if (Object.entries(change).every(([key, value]) => mine[key as 'user'] === value)) return;
  mine = { ...mine, ...change };
  beat();
}

export function iLeave() {
  mine = { ...mine, user: '', view: null, edit: null };
  send({ t: 'bye', tab: TAB });
}

function setEdit(record: string | null) {
  mine = { ...mine, edit: record, since: Date.now(), touched: Date.now() };
  beat();
  changed();
}

export function setMate(peer: Omit<Peer, 'seen'> | null, tab: string) {
  if (peer) others.set(tab, { ...peer, seen: Date.now() });
  else others.delete(tab);
  send(peer ? { t: 'here', peer } : { t: 'bye', tab });
  changed();
}

export const usePeers = () => useSyncExternalStore((fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
}, () => snapshot);

export function useEditLock(record: string | null): Peer | null {
  const peers = usePeers();
  useEffect(() => {
    if (!record) return undefined;
    setEdit(record);
    return () => { if (mine.edit === record) setEdit(null); };
  }, [record]);
  const now = peers.reduce((last, p) => Math.max(last, p.seen), 0);
  const rivals = record ? peers.filter((p) => p.edit === record) : [];
  const holder = record && rivals.length ? holderOf([...rivals, mine.edit === record ? mine : { ...mine, edit: record, since: Number.MAX_SAFE_INTEGER, touched: now }], record, now) : null;
  const locked = holder && holder.tab !== TAB ? rivals.find((p) => p.tab === holder.tab)! : null;
  const lost = Boolean(locked && locked.since > mine.since && mine.edit === record);
  useEffect(() => { if (lost) setEdit(record); }, [lost, record]);
  return locked;
}
