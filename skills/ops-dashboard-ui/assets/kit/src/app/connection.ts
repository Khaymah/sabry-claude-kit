import { retryFailed } from '../lib/failedLoads.ts';
import { classify, isDown, type Down, type Outcome } from '../lib/outcome.ts';
import { createStore } from '../lib/store.ts';

export type Probe = () => Promise<number>;

export const RETRY_WAITS = [2_000, 4_000, 8_000, 15_000, 30_000];
export const REQUEST_LIMIT = 10_000;

const store = createStore<{ down: Down | null; checking: boolean; missing: boolean }>({ down: null, checking: false, missing: false });
export const useConnection = store.use;
export const getConnection = store.get;
export const markMissing = (missing: boolean) => store.set({ missing });

let probe: Probe | null = null;
let restored: () => void = () => undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<void> | null = null;
let again = false;
let tries = 0;
let round = 0;

const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

function reset() {
  clearTimeout(timer);
  running = null;
  again = false;
  tries = 0;
  round += 1;
  store.set({ down: null, checking: false });
}

export function reportSuccess() {
  const wasDown = store.get().down !== null;
  if (!wasDown && !running) return;
  reset();
  if (!wasDown) return;
  retryFailed();
  restored();
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => void retryNow(), RETRY_WAITS[Math.min(tries, RETRY_WAITS.length - 1)]);
  tries += 1;
}

export function inTime<T>(ask: () => Promise<T>, ms = REQUEST_LIMIT) {
  return new Promise<T>((resolve, reject) => {
    const limit = setTimeout(reject, ms);
    ask().then(resolve, reject).finally(() => clearTimeout(limit));
  });
}

export function loadAgain(reload?: () => unknown): Promise<boolean> {
  if (!reload) return Promise.resolve(false);
  return inTime(async () => void (await reload())).then(() => true, () => false);
}

async function check(ask: Probe) {
  const mine = round;
  clearTimeout(timer);
  store.set({ checking: true });
  const status = await inTime(ask).catch(() => null);
  if (mine !== round) return;
  store.set({ checking: false });
  const outcome = classify(status, online());
  if (!isDown(outcome)) return reportSuccess();
  store.set({ down: outcome });
  schedule();
}

export function retryNow(): Promise<void> {
  if (!probe) return Promise.resolve();
  if (!running) {
    const mine: Promise<void> = check(probe).finally(() => {
      if (running !== mine) return;
      running = null;
      if (!again) return;
      again = false;
      if (store.get().down) void retryNow();
    });
    running = mine;
  }
  return running;
}

function lose(down: Down) {
  const known = store.get().down !== null;
  store.set({ down });
  if (!known) schedule();
}

export function reportFailure(status: number | null): Outcome {
  const outcome = classify(status, online());
  if (!isDown(outcome)) reportSuccess();
  else if (!probe || !online()) lose(outcome);
  else if (!store.get().down) void retryNow();
  return outcome;
}

export function watchConnection(ask: Probe, onRestore: () => void): () => void {
  probe = ask;
  restored = onRestore;
  const lost = () => lose('offline');
  const back = () => {
    if (running) again = true;
    else if (store.get().down) void retryNow();
  };
  const seen = () => {
    if (globalThis.document?.visibilityState === 'visible' && store.get().down) void retryNow();
  };
  globalThis.addEventListener?.('offline', lost);
  globalThis.addEventListener?.('online', back);
  globalThis.document?.addEventListener('visibilitychange', seen);
  return () => {
    globalThis.removeEventListener?.('offline', lost);
    globalThis.removeEventListener?.('online', back);
    globalThis.document?.removeEventListener('visibilitychange', seen);
    probe = null;
    restored = () => undefined;
    reset();
  };
}
