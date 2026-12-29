#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, '..', 'assets', 'kit');
const [target, ...modules] = process.argv.slice(2);
if (!target || target.startsWith('--')) {
  console.error('usage: node create.mjs <new-folder> [--all | <module>…]\n  --all makes the complete example: every page, sheet, filter and setting.\n  Without modules you get the shell, the overview and one list.');
  process.exit(2);
}
const root = resolve(target);
if (existsSync(root) && readdirSync(root).some((name) => name !== '.git')) {
  console.error(`${root} is not empty. Nothing was written.`);
  process.exit(1);
}
const skip = new Set(['node_modules', 'dist']);
cpSync(kit, root, { recursive: true, filter: (from) => !relative(kit, from).split(/[\\/]/).some((part) => skip.has(part)) });
const file = join(root, 'package.json');
const pkg = JSON.parse(readFileSync(file, 'utf8'));
pkg.name = basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+/, '') || 'dashboard';
writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
if (modules.length) {
  const done = spawnSync(process.execPath, [join(here, 'add-module.mjs'), root, ...modules], { stdio: 'inherit' });
  if (done.status) process.exit(done.status);
}
console.log(`Ready: ${root}\nNext: npm install && npm run dev`);
