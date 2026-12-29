import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromXlsx, guessMap, mapByNames, parseCsv, readSheet, readText, type MapField } from './readFile.ts';
import { toXlsx } from '../../lib/xlsx.ts';

const FIELDS: MapField[] = [{ id: 'name', label: 'الاسم', names: ['name', 'اسم العميل'] }, { id: 'phone', label: 'الموبايل', names: ['phone', 'mobile', 'تليفون', 'رقم'] }, { id: 'city', label: 'المدينة', names: ['city'] }];

test('an Excel file we write is read back the same, with Arabic, symbols and gaps', async () => {
  const file = toXlsx('العملاء [1]', ['الاسم', 'الموبايل', 'ملاحظة'], [['عمر & <خالد>', '+20 1016262127', null], ['=1+1', 5, 'سطر\nتاني']]);
  assert.deepEqual(await fromXlsx(file as Uint8Array<ArrayBuffer>), [['الاسم', 'الموبايل', 'ملاحظة'], ['عمر & <خالد>', '+20 1016262127', ''], ['=1+1', '5', 'سطر\nتاني']]);
});

test('real Excel sheets: shared strings, skipped cells and long numbers', () => {
  const strings = '<sst><si><t>الاسم</t></si><si><r><t>عمر </t></r><r><t>خالد</t></r></si></sst>';
  const sheet = '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="str"><v>a&amp;b</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"/><c r="C2"><v>2.01016262127E+11</v></c></row></sheetData>';
  assert.deepEqual(readSheet(sheet, strings), [['الاسم', '', 'a&b'], ['عمر خالد', '', '201016262127']]);
});

test('a broken file is refused', async () => {
  await assert.rejects(fromXlsx(new TextEncoder().encode('name,phone') as Uint8Array<ArrayBuffer>));
});

test('csv keeps quotes, commas and new lines, and finds the separator', () => {
  assert.deepEqual(parseCsv('\ufeffالاسم,الموبايل\r\n"خالد، ""أبو علي""",0101\r\n"a,b\nc",2\r\n\r\n'), [['الاسم', 'الموبايل'], ['خالد، "أبو علي"', '0101'], ['a,b\nc', '2']]);
  assert.deepEqual(parseCsv('a;b\n1;2,5'), [['a', 'b'], ['1', '2,5']]);
  assert.deepEqual(parseCsv('a\tb\n1\t2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsv(''), []);
});

test('old Arabic files from Excel are readable', () => {
  assert.equal(readText(Uint8Array.from([0xc7, 0xe1, 0xc7, 0xd3, 0xe3])), 'الاسم');
  assert.equal(readText(new TextEncoder().encode('الاسم')), 'الاسم');
});

test('columns are matched by meaning, once each, and a saved template follows the names', () => {
  assert.deepEqual(guessMap(['رقم التليفون', 'إسم العميل', 'City', ''], FIELDS), { phone: 0, name: 1, city: 2 });
  assert.deepEqual(guessMap(['x', 'y'], FIELDS), {});
  assert.deepEqual(mapByNames(['City', 'الاسم'], { name: 'الاسم', city: 'city', phone: 'الموبايل' }), { name: 1, city: 0 });
});
