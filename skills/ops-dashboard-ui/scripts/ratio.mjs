#!/usr/bin/env node
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a));
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

if (!target) {
  console.error('usage: node ratio.mjs <url|file.html> [--light] [--width 1440] [--height 900] [--storage state.json] [--out shot.png] [--wait 1500]');
  process.exit(2);
}

const url = existsSync(target) ? pathToFileURL(resolve(target)).href : target;
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: Number(opt('width', 1440)), height: Number(opt('height', 900)) },
  storageState: opt('storage', undefined),
});
const page = await context.newPage();
await page.goto(url, { waitUntil: 'networkidle' });
if (flag('light')) await page.evaluate(() => document.documentElement.classList.add('light'));
else await page.evaluate(() => document.documentElement.classList.remove('light'));
await page.waitForTimeout(Number(opt('wait', 1500)));
await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' });

const shot = await page.screenshot({ type: 'png', path: opt('out', undefined) });

const result = await page.evaluate(async (b64) => {
  const SLOTS = {
    base: ['--p60-surface'],
    structure: ['--p30-canvas', '--p30-chrome', '--p30-fill', '--p30-hover', '--p30-line', '--p30-line-strong', '--row-line'],
    accent: ['--p10-accent', '--p10-accent-ink', '--p10-on-accent'],
    text: ['--p60-ink', '--p60-ink-strong', '--p60-ink-muted'],
  };
  const probe = document.createElement('div');
  document.body.appendChild(probe);
  const read = (name) => {
    probe.style.backgroundColor = '';
    probe.style.backgroundColor = `var(${name})`;
    const m = getComputedStyle(probe).backgroundColor.match(/[\d.]+/g);
    if (!m || (m.length === 4 && Number(m[3]) === 0)) return null;
    return m.slice(0, 3).map(Number);
  };
  const mix = (a, b, t) => a.map((v, i) => Math.round(v * t + b[i] * (1 - t)));
  const refs = [];
  const missing = [];
  for (const [group, names] of Object.entries(SLOTS)) {
    for (const name of names) {
      const rgb = read(name);
      if (rgb) refs.push({ group, rgb });
      else if (name.startsWith('--p')) missing.push(name);
    }
  }
  const ink = read('--p10-accent-ink');
  const grounds = ['--p60-surface', '--p30-canvas', '--p30-chrome'].map(read).filter(Boolean);
  if (ink) for (const g of grounds) for (const t of [0.05, 0.1, 0.12, 0.13, 0.16, 0.18, 0.2]) refs.push({ group: 'accent', rgb: mix(ink, g, t) });
  probe.remove();

  const img = new Image();
  img.src = `data:image/png;base64,${b64}`;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, img.width, img.height).data;

  const counts = { base: 0, structure: 0, accent: 0, text: 0, other: 0 };
  const cache = new Map();
  const LIMIT = 10 * 10 * 3;
  for (let i = 0; i < data.length; i += 4) {
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    let group = cache.get(key);
    if (group === undefined) {
      let best = Infinity;
      group = 'other';
      for (const ref of refs) {
        const d = (ref.rgb[0] - data[i]) ** 2 + (ref.rgb[1] - data[i + 1]) ** 2 + (ref.rgb[2] - data[i + 2]) ** 2;
        if (d < best) {
          best = d;
          group = ref.group;
        }
      }
      if (best > LIMIT) group = 'other';
      cache.set(key, group);
    }
    counts[group] += 1;
  }
  return { counts, missing, total: data.length / 4 };
}, shot.toString('base64'));

await browser.close();

const { counts, missing, total } = result;
if (missing.length) {
  console.error(`palette slots not filled: ${missing.join(', ')}`);
  process.exit(2);
}
const scored = counts.base + counts.structure + counts.accent;
const pct = (n) => (scored ? (n / scored) * 100 : 0);
const share = { base: pct(counts.base), structure: pct(counts.structure), accent: pct(counts.accent) };
const band = { base: [55, 68], structure: [25, 40], accent: [1.5, 10] };
const rows = [
  ['60 base', share.base, band.base],
  ['30 structure', share.structure, band.structure],
  ['10 accent', share.accent, band.accent],
];
let ok = true;
console.log(`${flag('light') ? 'light' : 'dark'} · ${url}`);
for (const [label, value, [lo, hi]] of rows) {
  const pass = value >= lo && value <= hi;
  ok &&= pass;
  console.log(`${label.padEnd(13)} ${value.toFixed(1).padStart(5)}%   target ${lo}–${hi}%   ${pass ? 'OK' : 'OUT'}`);
}
console.log(`ignored: text ${((counts.text / total) * 100).toFixed(1)}%, other (images, status, antialias) ${((counts.other / total) * 100).toFixed(1)}%`);
process.exit(ok ? 0 : 1);
