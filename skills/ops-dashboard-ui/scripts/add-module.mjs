#!/usr/bin/env node
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHELF = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'modules');
const ORDER = ['requests', 'calendar', 'insights', 'org', 'access', 'data-io', 'documents', 'rules', 'trash', 'live', 'help'];
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const fail = (text) => {
  console.error(text);
  process.exit(1);
};

const [target, ...asked] = process.argv.slice(2);
if (!target) {
  console.error(`usage: node add-module.mjs <project> --all | <module> [<module>…]\n\n${ORDER.map((id) => `  ${id.padEnd(10)} ${read(join(SHELF, id, 'module.json')).title}`).join('\n')}`);
  process.exit(2);
}
const root = resolve(target);
const src = join(root, 'src');
const ids = asked.includes('--all') ? ORDER : asked.filter((id) => !id.startsWith('--'));
if (!ids.length) fail('Name one module at least, or --all.');
const unknown = ids.filter((id) => !ORDER.includes(id));
if (unknown.length) fail(`No such module: ${unknown.join(', ')}. There are: ${ORDER.join(', ')}.`);
if (!existsSync(join(src, 'app', 'modules.ts'))) fail(`${src}/app/modules.ts is missing. Copy the kit first (New), or its src/app folder (Convert).`);

const taken = ids.filter((id) => existsSync(join(src, 'modules', id)));
if (taken.length) fail(`Already there, nothing was written: ${taken.join(', ')}. Delete the folder first to install it again.`);

const locales = Object.fromEntries(['en', 'ar'].map((lng) => [lng, read(join(src, 'i18n', 'locales', `${lng}.json`))]));
for (const id of ids) {
  for (const lng of ['en', 'ar']) {
    const words = read(join(SHELF, id, 'locales', `${lng}.json`));
    const clash = Object.keys(words).filter((key) => key in locales[lng]);
    if (clash.length) fail(`${id}: src/i18n/locales/${lng}.json already has ${clash.join(', ')}. Nothing was written.`);
    Object.assign(locales[lng], words);
  }
}

const pkg = read(join(root, 'package.json'));
const added = [];
for (const id of ids) {
  const into = join(src, 'modules', id);
  cpSync(join(SHELF, id), into, { recursive: true });
  rmSync(join(into, 'locales'), { recursive: true });
  rmSync(join(into, 'module.json'));
  for (const [name, version] of Object.entries(read(join(SHELF, id, 'module.json')).dependencies)) {
    if (pkg.dependencies[name]) continue;
    pkg.dependencies[name] = version;
    added.push(name);
  }
}
for (const lng of ['en', 'ar']) save(join(src, 'i18n', 'locales', `${lng}.json`), locales[lng]);
if (added.length) {
  pkg.dependencies = Object.fromEntries(Object.entries(pkg.dependencies).sort(([a], [b]) => (a < b ? -1 : 1)));
  save(join(root, 'package.json'), pkg);
}

const here = readdirSync(join(src, 'modules'));
const names = [...ORDER.filter((id) => here.includes(id)), ...here.filter((id) => !ORDER.includes(id)).sort()];
const word = (id) => id.replace(/-(\w)/g, (_, c) => c.toUpperCase());
writeFileSync(
  join(src, 'app', 'modules.ts'),
  `import type { AppModule } from './module';\n${names.map((id) => `import ${word(id)} from '@/modules/${id}';\n`).join('')}\nexport const MODULES: AppModule[] = [${names.map(word).join(', ')}];\n`,
);
console.log(`Added ${ids.join(', ')}.${added.length ? ` New packages: ${added.join(', ')}.` : ''} Next: npm install && npm run build.`);
