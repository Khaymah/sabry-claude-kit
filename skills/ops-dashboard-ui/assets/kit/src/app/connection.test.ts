import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { watchLoad } from '../lib/failedLoads.ts';
import { getConnection, reportFailure, reportSuccess, retryNow, watchConnection, RETRY_WAITS, inTime, loadAgain } from './connection.ts';

let status: number | null = 200;
let asked = 0;
let restored = 0;
let stop = () => {};
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};
const pass = async (ms: number) => {
  mock.timers.tick(ms);
  await settle();
};

const browser = new EventTarget();
const tab = Object.assign(new EventTarget(), { visibilityState: 'visible' });
Object.assign(globalThis, { document: tab, addEventListener: browser.addEventListener.bind(browser), removeEventListener: browser.removeEventListener.bind(browser) });
const fire = async (name: string, on: EventTarget = browser) => {
  on.dispatchEvent(new Event(name));
  await settle();
};

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] });
  status = 200;
  asked = 0;
  restored = 0;
  stop = watchConnection(async () => {
    asked += 1;
    if (status === null) throw new Error('no answer');
    return status;
  }, () => { restored += 1; });
});

afterEach(() => {
  stop();
  mock.timers.reset();
});

test('a single broken request with a healthy server shows nothing and refreshes nothing', async () => {
  assert.equal(reportFailure(500), 'unreachable');
  await settle();
  assert.deepEqual([getConnection().down, asked, restored], [null, 1, 0]);
});

test('a 401 or a refusal never counts as a lost connection', async () => {
  assert.equal(reportFailure(401), 'signedOut');
  assert.equal(reportFailure(403), 'error');
  await settle();
  assert.deepEqual([getConnection().down, asked], [null, 0]);
});

test('waits grow, then the state leaves by itself and refreshes once', async () => {
  status = 503;
  reportFailure(503);
  await settle();
  assert.equal(getConnection().down, 'unreachable');
  for (const [i, wait] of [...RETRY_WAITS, RETRY_WAITS.at(-1)!].entries()) {
    await pass(wait - 1);
    assert.equal(asked, i + 1);
    await pass(1);
    assert.equal(asked, i + 2);
  }
  status = 200;
  await pass(RETRY_WAITS.at(-1)!);
  assert.deepEqual([getConnection().down, restored], [null, 1]);
});

test('try now asks at once, and the kind follows the latest answer', async () => {
  status = null;
  reportFailure(null);
  await settle();
  assert.equal(getConnection().down, 'offline');
  status = 502;
  await retryNow();
  assert.equal(getConnection().down, 'unreachable');
  status = 200;
  await retryNow();
  assert.deepEqual([getConnection().down, restored], [null, 1]);
});

test('a probe that never answers is given up', async () => {
  stop();
  stop = watchConnection(() => new Promise<number>(() => {}), () => {});
  reportFailure(null);
  await pass(10_000);
  assert.equal(getConnection().down, 'offline');
});

test('any successful request ends the state', async () => {
  status = 503;
  reportFailure(503);
  await settle();
  reportSuccess();
  assert.deepEqual([getConnection().down, restored], [null, 1]);
  await pass(60_000);
  assert.equal(asked, 1);
});

test('the offline event shows the state at once, and the next good answer ends it', async () => {
  await fire('offline');
  assert.deepEqual([getConnection().down, asked], ['offline', 0]);
  await fire('online');
  assert.deepEqual([getConnection().down, asked, restored], [null, 1, 1]);
});

test('coming back to the tab asks at once, only while down', async () => {
  await fire('visibilitychange', tab);
  assert.equal(asked, 0);
  status = 503;
  reportFailure(503);
  await settle();
  tab.visibilityState = 'hidden';
  await fire('visibilitychange', tab);
  assert.equal(asked, 1);
  tab.visibilityState = 'visible';
  status = 200;
  await fire('visibilitychange', tab);
  assert.deepEqual([getConnection().down, asked], [null, 2]);
});

test('an online event during a probe asks once more right after it', async () => {
  stop();
  const answers: Array<(status: number) => void> = [];
  stop = watchConnection(() => new Promise<number>((resolve) => answers.push(resolve)), () => {});
  reportFailure(503);
  await fire('online');
  await fire('online');
  assert.equal(answers.length, 1);
  answers[0]!(503);
  for (let i = 0; i < 4; i += 1) await settle();
  assert.equal(answers.length, 2);
  answers[1]!(200);
  for (let i = 0; i < 4; i += 1) await settle();
  assert.deepEqual([getConnection().down, answers.length], [null, 2]);
});

test('stop ends the retries and stops listening', async () => {
  status = 503;
  reportFailure(503);
  await settle();
  stop();
  await pass(120_000);
  await fire('offline');
  await fire('online');
  assert.deepEqual([getConnection().down, asked, restored], [null, 1, 0]);
});

test('after a recovery the waits start short again', async () => {
  status = 503;
  reportFailure(503);
  await settle();
  for (const wait of RETRY_WAITS.slice(0, 3)) await pass(wait);
  status = 200;
  await retryNow();
  assert.equal(getConnection().down, null);
  status = 503;
  reportFailure(503);
  await settle();
  const before = asked;
  await pass(RETRY_WAITS[0]!);
  assert.equal(asked, before + 1);
});

test('code that failed to load is renewed when the connection is back, with nothing on screen', async () => {
  let renewed = 0;
  status = null;
  reportFailure(null);
  await settle();
  await assert.rejects(watchLoad(Promise.reject(new Error('no chunk')), () => { renewed += 1; }));
  assert.equal(renewed, 0);
  status = 200;
  await retryNow();
  assert.equal(renewed, 1);
});

test('a request with no answer in the limit counts as failed', async () => {
  const lost = assert.rejects(inTime(() => new Promise<number>(() => undefined), 5));
  await pass(5);
  await lost;
  assert.equal(await inTime(async () => 1, 5), 1);
});

test('a reload is reported as done only when the page gave one and it answered', async () => {
  assert.equal(await loadAgain(), false);
  assert.equal(await loadAgain(() => undefined), true);
  assert.equal(await loadAgain(() => Promise.reject(new Error('no'))), false);
});
