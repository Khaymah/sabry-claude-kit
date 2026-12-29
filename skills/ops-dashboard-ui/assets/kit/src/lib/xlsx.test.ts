import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toXlsx } from './xlsx.ts';

const read = (file: Uint8Array) => new TextDecoder().decode(file);

test('text, numbers and dates keep their type', () => {
  const file = read(toXlsx('Records [1]', ['Name', 'Amount', 'Created'], [['a & <b>', 5, new Date(2026, 11, 29)], ['=1+1', null, null]]));
  assert.ok(file.startsWith('PK'));
  assert.match(file, /a &amp; &lt;b&gt;/);
  assert.match(file, /<c><v>5<\/v><\/c>/);
  assert.match(file, /<c s="2"><v>\d+/);
  assert.match(file, /inlineStr"><is><t xml:space="preserve">=1\+1/);
  assert.match(file, /sheet name="Records {2}1 "/);
});

test('the sheet follows the reading direction', () => {
  assert.match(read(toXlsx('x', [], [], true)), /rightToLeft="1"/);
  assert.doesNotMatch(read(toXlsx('x', [], [])), /rightToLeft/);
});
