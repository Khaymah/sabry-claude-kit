import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

type Tree = { [key: string]: string | Tree };
const load = (lng: string) => JSON.parse(readFileSync(new URL(`./locales/${lng}.json`, import.meta.url), 'utf8')) as Tree;
const PLURAL = /_(zero|one|two|few|many|other)$/;
const flat = (tree: Tree, path = ''): Array<[string, string]> => Object.entries(tree).flatMap(([key, value]) => (typeof value === 'string' ? [[path + key, value] as [string, string]] : flat(value, `${path}${key}.`)));
const holes = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

test('both languages have the same keys', () => {
  const names = (lng: string) => [...new Set(flat(load(lng)).map(([key]) => key.replace(PLURAL, '')))].sort();
  assert.deepEqual(names('ar'), names('en'));
});

test('Arabic counts have every plural form', () => {
  const keys = new Set(flat(load('ar')).map(([key]) => key));
  for (const key of [...keys].filter((k) => k.endsWith('_other'))) for (const form of ['zero', 'one', 'two', 'few', 'many']) assert.ok(keys.has(key.replace(/other$/, form)), `${key} has no ${form}`);
});

test('plain texts keep the same placeholders', () => {
  const ar = new Map(flat(load('ar')));
  for (const [key, text] of flat(load('en'))) if (!PLURAL.test(key)) assert.deepEqual(holes(ar.get(key) ?? ''), holes(text), key);
});
