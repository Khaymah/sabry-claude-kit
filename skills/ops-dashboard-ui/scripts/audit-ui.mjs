#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = args.find((a) => /^https?:/.test(a));
if (!base) {
  console.error('usage: node audit-ui.mjs <address the app opens on, with its basename> [--widths 1440,360,320] [--langs ar,en] [--modes dark,light] [--routes /a,/b] [--offline /a,/b] [--lang-key app.language] [--storage state.json] [--out dir] [--shots]');
  process.exit(2);
}
const list = (name, fallback) => opt(name, fallback).split(',').filter(Boolean);
const home = new URL(base);
if (!home.pathname.endsWith('/')) home.pathname += '/';
const root = home.pathname.slice(0, -1);
const inApp = (path) => {
  const bare = path.replace(/\/$/, '');
  return (bare === root || bare.startsWith(`${root}/`) ? bare : root + bare) || '/';
};
const addressOf = (path) => new URL(path === root ? home.pathname : path, base).href;
const widths = list('widths', '1440,360,320').map(Number);
const langs = list('langs', 'ar,en');
const modes = list('modes', 'dark');
const routes = list('routes', '').map(inApp);
const out = opt('out', '');
const shots = args.includes('--shots') && out;
const cut = list('offline', '').map(inApp);
const LAYERS = '.sheet-panel, .popup, [role=alertdialog]';
if (out) mkdirSync(out, { recursive: true });

function lint(root) {
  const found = [];
  const visible = (e) => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.opacity !== '0' && !e.closest('[aria-hidden=true],.sr-only,[inert]');
  };
  const name = (e) => (e.innerText || e.getAttribute('aria-label') || e.placeholder || e.tagName).replace(/\s+/g, ' ').trim().slice(0, 34);
  const scrollsX = (e) => ['auto', 'scroll'].includes(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1;
  const all = [...root.querySelectorAll('*')].filter((e) => visible(e) && !e.closest('svg') && !e.closest('[data-audit-skip]'));
  const leaves = [];
  for (const e of all) {
    if (e.matches('input[type=checkbox],input[type=radio]')) continue;
    const words = [...e.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
    const control = e.matches('button,a[href],select,input,textarea,[data-badge]');
    if (!words.length && !control) continue;
    let rects = [e.getBoundingClientRect()];
    if (words.length && !control) {
      const range = document.createRange();
      rects = words.flatMap((n) => {
        range.selectNodeContents(n);
        return [...range.getClientRects()];
      });
    }
    leaves.push({ e, rects: rects.filter((r) => r.width > 1 && r.height > 1) });
  }
  const shownPart = (e, r) => {
    let a = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const b = p.getBoundingClientRect();
      a = { left: Math.max(a.left, b.left), right: Math.min(a.right, b.right), top: Math.max(a.top, b.top), bottom: Math.min(a.bottom, b.bottom) };
    }
    return a.right - a.left > 2 && a.bottom - a.top > 2 ? a : null;
  };
  const floating = (e) => {
    if (e.closest('.phone-action,[role=toolbar],[data-sonner-toaster]')) return true;
    for (let p = e; p && p !== root; p = p.parentElement) if (['sticky', 'fixed'].includes(getComputedStyle(p).position)) return true;
    return false;
  };
  const boxes = leaves.map((l) => ({ e: l.e, float: floating(l.e), parts: l.rects.map((r) => shownPart(l.e, r)).filter(Boolean) }));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.float || b.float || a.e.contains(b.e) || b.e.contains(a.e)) continue;
      if (a.e.matches('input') && a.e.parentElement.contains(b.e) && b.e.matches('button')) continue;
      for (const x of a.parts) {
        for (const y of b.parts) {
          const w = Math.min(x.right, y.right) - Math.max(x.left, y.left);
          const h = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
          if (w > 3 && h > 5) found.push(`OVERLAP «${name(a.e)}» × «${name(b.e)}» ${Math.round(w)}x${Math.round(h)}`);
        }
      }
    }
  }
  for (const { e, rects } of leaves) {
    for (const r of rects) {
      for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
        const s = getComputedStyle(p);
        const b = p.getBoundingClientRect();
        const hidesY = s.overflowY !== 'visible';
        const hidesX = s.overflowX !== 'visible';
        if (!hidesY && !hidesX) continue;
        const pane = p.matches('main,.scroll-mobile') || (p.scrollHeight > p.clientHeight + 24 && s.overflowY !== 'hidden');
        if (hidesY && !pane && r.height > 6 && (b.top - r.top > 2.5 || r.bottom - b.bottom > 2.5)) {
          found.push(`CLIP-Y «${name(e)}» ${Math.round(Math.max(b.top - r.top, r.bottom - b.bottom))}px`);
          break;
        }
        if (hidesX && !scrollsX(p) && !p.matches('main') && s.textOverflow !== 'ellipsis' && (b.left - r.left > 2.5 || r.right - b.right > 2.5)) {
          found.push(`CLIP-X «${name(e)}» ${Math.round(Math.max(b.left - r.left, r.right - b.right))}px`);
          break;
        }
        if (pane || scrollsX(p)) break;
      }
      if (r.left < -1 || r.right > innerWidth + 1) {
        let scrolls = false;
        for (let p = e.parentElement; p; p = p.parentElement) if (scrollsX(p)) scrolls = true;
        if (!scrolls) found.push(`OFFSCREEN «${name(e)}» ${Math.round(r.left)}..${Math.round(r.right)}`);
      }
    }
  }
  for (const e of all) {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    if (e.matches('button,a[href]') && !e.matches('[data-no-tip]') && e.querySelector('svg') && !e.innerText.trim() && r.width < r.height * 0.85) found.push(`SQUASH «${name(e)}» ${Math.round(r.width)}x${Math.round(r.height)}`);
    if (e.matches('button,select,a[href]') && !e.closest('p') && r.height < 24 && s.display !== 'inline' && !e.closest('[data-inline]')) found.push(`SMALL «${name(e)}» ${Math.round(r.width)}x${Math.round(r.height)}`);
    if (e.matches('button,[data-badge]') && e.innerText.trim() && r.height > 50 && r.width < 200 && !e.querySelector('span,div')) found.push(`BTN-WRAP «${name(e)}» ${Math.round(r.width)}x${Math.round(r.height)}`);
    if (e.childElementCount === 0 && (e.textContent || '').trim().length > 4 && !e.matches('textarea') && r.width < 44 && r.height > 3 * parseFloat(s.lineHeight || '20')) found.push(`LETTERS «${name(e)}» ${Math.round(r.width)}x${Math.round(r.height)}`);
    if (innerWidth < 768 && s.textOverflow === 'ellipsis' && s.overflowX === 'hidden' && e.scrollWidth > e.clientWidth + 1 && !e.matches('input,select')) found.push(`CUT «${name(e)}»`);
  }
  if (document.documentElement.scrollWidth > innerWidth) found.push(`PAGE-WIDE ${document.documentElement.scrollWidth - innerWidth}px`);
  const bad = (root.innerText.match(/\bundefined\b|\bNaN\b|\[object|\bnull\b/g) || []).join(' ');
  if (bad) found.push(`TEXT ${bad}`);
  const keys = (root.innerText.match(/\b[a-z]+(\.[a-zA-Z]+){1,4}\b/g) || []).filter((k) => /^(common|smart|settings|records|overview|filters|nav|app|states|bulk|pagination|dataTable|people|sheets|ops|requests|calendar|insights|org|access|dataIo|rules|trash|live|help|connection)\./.test(k));
  if (keys.length) found.push(`UNTRANSLATED ${[...new Set(keys)].join(' ')}`);
  return [...new Set(found)];
}

const browser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
const report = {};
let checked = 0;

async function one(width, lang, mode) {
  const phone = width < 768;
  const context = await browser.newContext({ viewport: { width, height: phone ? 740 : 900 }, isMobile: phone, hasTouch: phone, reducedMotion: 'reduce', storageState: opt('storage', undefined) });
  await context.addInitScript(([key, value, look]) => {
    localStorage.setItem(key, value);
    localStorage.setItem('app.colorMode', look);
  }, [opt('lang-key', 'app.language'), lang, mode]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const tag = `${width}-${lang}-${mode}`;
  const add = (where, issues) => {
    checked += 1;
    if (issues.length) report[`${tag} ${where}`] = issues;
  };
  page.on('pageerror', (e) => { report[`${tag} page error`] = [`ERROR ${e.message.slice(0, 200)}`]; });
  const shoot = (where) => (shots ? page.screenshot({ path: join(out, `${tag}-${where.replace(/[^\w]+/g, '_')}.png`) }) : null);
  const settle = async () => {
    await page.waitForFunction(() => !document.querySelector('[aria-busy=true]'), undefined, { timeout: 8000 }).catch(() => undefined);
    await page.waitForTimeout(250);
  };
  await page.goto(home.href, { waitUntil: 'networkidle' });
  if (mode === 'light') await page.evaluate(() => document.documentElement.classList.add('light'));
  await settle();
  const paths = routes.length ? routes : [...new Set(await page.$$eval('nav a[href]', (a) => a.map((x) => x.getAttribute('href'))))];
  const lintLayer = async (where) => {
    const layer = page.locator(LAYERS).last();
    if (!(await layer.count())) return false;
    const tabs = await layer.locator('[role=tab]').count();
    for (let i = 0; i < Math.max(1, tabs); i += 1) {
      if (tabs) await layer.locator('[role=tab]').nth(i).click();
      await page.waitForTimeout(150);
      const label = tabs ? `${where} tab ${i + 1}` : where;
      add(label, await layer.evaluate(lint));
      await shoot(label);
    }
    return true;
  };
  const closeAll = async () => {
    for (let i = 0; i < 4 && (await page.locator(LAYERS).count()); i += 1) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(420);
    }
  };
  for (const path of paths) {
    await page.goto(addressOf(path), { waitUntil: 'networkidle' });
    if (mode === 'light') await page.evaluate(() => document.documentElement.classList.add('light'));
    await settle();
    const tabs = await page.locator('main [role=tab]').count();
    for (let i = 0; i < Math.max(1, tabs); i += 1) {
      if (tabs) {
        await page.locator('main [role=tab]').nth(i).click();
        await settle();
      }
      const where = tabs ? `${path} tab ${i + 1}` : path;
      add(where, await page.evaluate(lint_on_body));
      await shoot(where);
      const row = page.locator('main [data-card][role=button], main tbody tr[role=button]').first();
      if (await row.count()) {
        await row.click({ position: { x: 12, y: 8 } }).catch(() => undefined);
        await page.waitForTimeout(450);
        await lintLayer(`${where} row`);
        const inner = page.locator('.sheet-panel [aria-haspopup=dialog]');
        for (let k = 0; k < Math.min(4, await inner.count()); k += 1) {
          await inner.nth(k).click().catch(() => undefined);
          await page.waitForTimeout(450);
          await lintLayer(`${where} row > ${k + 1}`);
          await page.keyboard.press('Escape');
          await page.waitForTimeout(420);
        }
        await closeAll();
      }
      const openers = page.locator('main [aria-haspopup=dialog]:visible, .phone-action [aria-haspopup=dialog]:visible');
      for (let k = 0; k < Math.min(8, await openers.count()); k += 1) {
        await openers.nth(k).click().catch(() => undefined);
        await page.waitForTimeout(450);
        await lintLayer(`${where} opens ${k + 1}`);
        await closeAll();
      }
    }
  }
  for (const path of cut) {
    await page.goto(home.href, { waitUntil: 'networkidle' });
    if (mode === 'light') await page.evaluate(() => document.documentElement.classList.add('light'));
    await settle();
    await context.setOffline(true);
    if (phone) await page.locator('header button').first().click();
    await page.locator(`nav a[href="${path}"]`).click();
    await page.waitForTimeout(700);
    const where = `${path} opened offline`;
    const issues = await page.evaluate(lint_on_body);
    if (!(await page.locator('[data-connection-page]').count())) issues.push('NO-OFFLINE-STATE');
    await shoot(where);
    await context.setOffline(false);
    await page.locator('[data-connection]').waitFor({ state: 'detached' }).catch(() => undefined);
    await page.waitForTimeout(1500);
    await settle();
    if (await page.locator('[data-connection], main [role=alert]').count()) issues.push('NOT-BACK');
    if (new URL(page.url()).pathname !== path) issues.push('WRONG-PAGE');
    await shoot(`${path} back online`);
    add(where, issues);
  }
  const menu = page.locator('aside [aria-haspopup=dialog]').first();
  if (await menu.count()) {
    if (phone) {
      await page.locator('header button').first().click();
      await page.waitForTimeout(350);
      add('menu', await page.locator('aside').evaluate(lint));
      await shoot('menu');
    }
    await menu.click().catch(() => undefined);
    await page.waitForTimeout(450);
    await lintLayer('settings');
  }
  await context.close();
}

const lint_on_body = `(${lint.toString()})(document.body)`;
const jobs = widths.flatMap((w) => langs.flatMap((l) => modes.map((m) => () => one(w, l, m))));
while (jobs.length) await Promise.all(jobs.splice(0, 3).map((job) => job()));
await browser.close();

const grouped = new Map();
for (const [where, issues] of Object.entries(report)) for (const issue of issues) {
  const key = issue.replace(/\d+/g, '#');
  grouped.set(key, [...(grouped.get(key) ?? []), where]);
}
if (out) writeFileSync(join(out, 'audit.json'), JSON.stringify(report, null, 1));
for (const [issue, places] of [...grouped].sort((a, b) => b[1].length - a[1].length)) console.log(`${String(places.length).padStart(3)} ${issue} | ${places[0]}`);
console.log(`${checked} screens checked, ${Object.keys(report).length} with issues`);
process.exit(Object.keys(report).length ? 1 : 0);
