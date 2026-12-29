import { getPeople, me } from '@/app/directory';
import { createStore } from '@/lib/store';
import { TAB, setMate } from './live';

const ID = `mate-${TAB}`;
const WORKS = 9_000;
const RESTS = 6_000;
const store = createStore({ on: false });
let beat = 0;
let step = 0;
let since = 0;
let target: { record: string; title: string } | null = null;
let busy = false;

function say() {
  const user = getPeople().find((p) => p.level === 2 && p.active && p.id !== me().id)!.id;
  const record = busy ? target?.record ?? null : null;
  setMate({ tab: ID, user, page: '/requests', view: record, title: target?.title ?? '', edit: record, since, touched: Date.now(), mate: true }, ID);
}

function turn() {
  busy = !busy;
  since = busy ? Date.now() : 0;
  say();
  step = window.setTimeout(turn, busy ? WORKS : RESTS);
}

export const useMate = () => store.use().on;
export const aimMate = (next: typeof target) => {
  if (!busy) target = next;
};

export function setMateOn(on: boolean) {
  if (store.get().on === on) return;
  store.set({ on });
  window.clearTimeout(step);
  window.clearInterval(beat);
  busy = false;
  if (!on) return setMate(null, ID);
  turn();
  beat = window.setInterval(say, 1_500);
}
