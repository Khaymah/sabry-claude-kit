#!/usr/bin/env node
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = args.find((a) => /^https?:/.test(a));
if (!base) {
  console.error('usage: node motion.mjs <address the app opens on, with its basename> [--list /path-of-a-page-with-a-smart-table] [--storage state.json]');
  process.exit(2);
}
const root = new URL(base).pathname.replace(/\/$/, '');
const inApp = (path) => (path === root || path.startsWith(`${root}/`) ? path : root + path);
const listPath = inApp(opt('list', '/records'));
const SPRING = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const PIXEL = 1;

const browser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
const results = [];
const check = async (name, run) => {
  try {
    const problems = (await run()).filter(Boolean);
    results.push([name, problems]);
  } catch (e) {
    results.push([name, [String(e.message).split('\n')[0].slice(0, 160)]]);
  }
};
const open = async (path, size = { width: 1440, height: 900 }) => {
  const context = await browser.newContext({ viewport: size, storageState: opt('storage', undefined) });
  await context.addInitScript(() => {
    window.__runs = [];
    const run = Element.prototype.animate;
    Element.prototype.animate = function animate(frames, timing) {
      window.__runs.push({ tag: this.tagName, duration: timing?.duration, easing: timing?.easing, pseudo: timing?.pseudoElement ?? null, props: Object.keys(Array.isArray(frames) ? frames[0] : frames), first: Array.isArray(frames) ? frames[0] : frames });
      return run.call(this, frames, timing);
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(new URL(path, base).href, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => !document.querySelector('main [aria-busy=true]'));
  await page.waitForTimeout(500);
  return page;
};
const runs = (page) => page.evaluate(() => window.__runs.splice(0));
const expect = (ok, text) => (ok ? null : text);
const css = (page, selector, props) => page.evaluate(([s, p]) => {
  const el = document.querySelector(s);
  if (!el) return null;
  const c = getComputedStyle(el);
  return Object.fromEntries(p.map((k) => [k, c[k]]));
}, [selector, props]);

const page = await open(listPath);

await check('columns swap', async () => {
  await page.locator('main button[aria-haspopup=dialog]').filter({ has: page.locator('svg.lucide-columns-3') }).first().click();
  await page.waitForTimeout(250);
  const widths = () => page.$$eval('thead th[data-col]', (l) => Object.fromEntries(l.map((x) => [x.dataset.col, x.getBoundingClientRect().width])));
  const before = await widths();
  await runs(page);
  await page.locator('[data-column] button').first().focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(60);
  const done = await runs(page);
  await page.waitForTimeout(500);
  const after = await widths();
  const cells = done.filter((r) => ['TH', 'TD'].includes(r.tag));
  const rows = done.filter((r) => r.tag === 'LI');
  return [
    expect(cells.length > 2 && cells.every((r) => r.duration === 380 && r.easing === SPRING), `cells: ${JSON.stringify(cells[0] ?? null)}`),
    expect(rows.length === 2 && rows.every((r) => r.duration === 240), `menu rows: ${rows.length}`),
    expect(Object.keys(before).every((k) => Math.abs(before[k] - after[k]) <= PIXEL), 'column widths changed'),
  ];
});
await check('columns hide keeps the height', async () => {
  const watch = page.evaluate(() => new Promise((done) => {
    const box = document.querySelector('main [data-table-wrapper]');
    const heights = [];
    const bars = [];
    const start = performance.now();
    const step = () => {
      if (heights.at(-1) !== box.offsetHeight) heights.push(box.offsetHeight);
      const bar = box.offsetHeight - box.clientHeight > 4;
      if (bars.at(-1) !== bar) bars.push(bar);
      if (performance.now() - start < 600) requestAnimationFrame(step);
      else done({ heights, bars });
    };
    step();
  }));
  await page.locator('[data-column] input').nth(1).click();
  const { heights, bars } = await watch;
  await page.locator('[data-column] input').nth(1).click();
  await page.waitForTimeout(450);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  return [expect(Math.max(...heights) - Math.min(...heights) <= PIXEL, `heights ${heights.join(' ')}`), expect(bars.length < 3, 'the scroll bar flickers')];
});
await check('table turn', async () => {
  const c = await css(page, 'tbody.turn-body', ['transitionDuration', 'transitionProperty']);
  return [expect(c?.transitionDuration === '0.17s, 0.17s', JSON.stringify(c))];
});
await check('sheet in and out', async () => {
  await page.locator('main tbody tr[role=button]').first().click({ position: { x: 200, y: 8 } });
  await page.waitForTimeout(60);
  const c = await css(page, '.sheet-panel', ['transitionDuration', 'transitionTimingFunction']);
  await page.waitForTimeout(400);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  const left = await page.locator('.sheet-panel').count();
  return [expect(c?.transitionDuration === '0.32s, 0.38s, 0.32s', JSON.stringify(c)), expect(left === 0, 'sheet stayed open')];
});
await check('sidebar fold', async () => {
  await runs(page);
  await page.locator('button[aria-expanded]').filter({ has: page.locator('svg.lucide-menu') }).last().click();
  await page.waitForTimeout(30);
  const done = await runs(page);
  let gap = 0;
  for (let i = 0; i < 8; i += 1) {
    gap = Math.max(gap, await page.evaluate(() => {
      const rail = document.querySelector('aside').getBoundingClientRect();
      const main = document.querySelector('main').getBoundingClientRect();
      return Math.max(0, document.dir === 'rtl' || document.documentElement.dir === 'rtl' ? rail.left - main.right : main.left - rail.right);
    }));
    await page.waitForTimeout(35);
  }
  await page.waitForTimeout(200);
  const width = await page.evaluate(() => document.querySelector('aside').offsetWidth);
  return [expect(done.length === 2 && done.every((r) => r.duration === 300), `runs ${JSON.stringify(done.map((r) => r.duration))}`), expect(gap < 2, `gap ${gap}px`), expect(width === 64, `rail ${width}px`)];
});
await check('theme reveal from the pressed point', async () => {
  await page.locator('aside button[aria-label]').nth(-2).click();
  await page.waitForTimeout(500);
  const target = page.locator('.sheet-panel input[value=light]');
  const box = await target.boundingBox();
  await runs(page);
  await target.click();
  await page.waitForTimeout(250);
  const done = (await runs(page)).find((r) => r.pseudo === '::view-transition-new(root)');
  await page.waitForTimeout(1100);
  const light = await page.evaluate(() => document.documentElement.classList.contains('light'));
  const at = `${Math.round(box.x + box.width / 2)}`;
  return [expect(done?.duration === 1000 && done.easing === 'ease-in-out', JSON.stringify(done ?? null)), expect(done && Math.abs(Number(String(done.first.clipPath).match(/at (\d+)/)?.[1]) - Number(at)) < 3, `origin ${JSON.stringify(done?.first)}`), expect(light, 'mode did not change')];
});
await check('motion off', async () => {
  await page.evaluate(() => { document.documentElement.dataset.dMotion = 'off'; });
  await runs(page);
  await page.locator('.sheet-panel input[value=dark]').click();
  await page.waitForTimeout(100);
  const done = await runs(page);
  return [expect(done.length === 0, `${done.length} animations still ran`)];
});

await browser.close();
let failed = 0;
for (const [name, problems] of results) {
  if (problems.length) failed += 1;
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}${problems.length ? `: ${problems.join('; ')}` : ''}`);
}
process.exit(failed ? 1 : 0);
