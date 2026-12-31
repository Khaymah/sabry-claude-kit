import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readableDiff, type DiffRow } from './readableDiff.ts';

const flat = (row: DiffRow) => (row.kind === 'gap' ? `…${row.count}` : `${{ same: ' ', add: '+', del: '-', edit: '~' }[row.kind]}${row.block.type}:${row.parts.map((part) => ({ same: part.text, add: `[+${part.text}+]`, del: `[-${part.text}-]` })[part.kind]).join('')}`);
const read = (...lines: string[]) => readableDiff(lines).map(flat);

test('an edited line shows once, with only its changed words marked', () => {
  assert.deepEqual(read('- - الحالة: لسه من غير كود. مستني يتأكد', '+ - الحالة: الكود اتنفّذ. مستني يتأكد'), ['~list:الحالة: [-لسه من غير كود-][+الكود اتنفّذ+]. مستني يتأكد']);
  assert.deepEqual(read('- The price is 500 now', '+ The price is 700 now'), ['~text:The price is [-500-][+700+] now']);
});

test('lines with little in common stay a removed one and an added one', () => {
  assert.deepEqual(read('- قرار قديم عن الاستضافة', '+ Something else entirely here'), ['-text:[-قرار قديم عن الاستضافة-]', '+text:[+Something else entirely here+]']);
});

test('each edited line finds its own partner in a block, in order', () => {
  assert.deepEqual(read('- one alpha beta gamma', '- a line that is gone for good', '- two delta epsilon zeta', '+ one alpha beta GAMMA', '+ two delta epsilon ZETA', '+ a brand new sentence'), [
    '~text:one alpha beta [-gamma-][+GAMMA+]',
    '-text:[-a line that is gone for good-]',
    '~text:two delta epsilon [-zeta-][+ZETA+]',
    '+text:[+a brand new sentence+]',
  ]);
});

test('blocks are told by their marks', () => {
  const types = readableDiff(['  # Title', '  - item', '  2. second', '  - [x] done', '  > quote', '  ---', '  plain', '  | a | b |', '  |---|:-:|', '  ']).map((row) => (row.kind === 'gap' ? 'gap' : row.block));
  assert.deepEqual(types, [
    { type: 'heading', level: 1, mark: '#' },
    { type: 'list', mark: '•', depth: 0 },
    { type: 'list', mark: '2.', depth: 0 },
    { type: 'list', mark: '☑', depth: 0 },
    { type: 'quote', mark: '>' },
    { type: 'rule' },
    { type: 'text' },
    { type: 'table' },
    { type: 'rule' },
    { type: 'blank' },
  ]);
});

test('a mark that changed is shown, not swallowed', () => {
  assert.deepEqual(read('- ## Scope of work', '+ ### Scope of work'), ['~heading:##[+#+] Scope of work']);
  assert.deepEqual(read('- - [ ] ship the page', '+ - [x] ship the page'), ['~text:- [[- -][+x+]] ship the page']);
  assert.deepEqual(read('- keep this word', '+ keep **this** word'), ['~text:keep [+**+]this[+**+] word']);
});

test('code keeps its marks and is not read as anything else', () => {
  assert.deepEqual(read('  ```ts', '- # not a title', '+ # not the title', '  ```', '  # Title'), [' code:```ts', '~code:# not [-a-][+the+] title', ' code:```', ' heading:Title']);
});

test('what was skipped is a count, and closes a code block nobody sees the end of', () => {
  assert.deepEqual(read('  ```ts', '  ... 12 unchanged lines', '+ # Title'), [' code:```ts', '…12', '+heading:[+Title+]']);
});

test('nothing of the source is lost', () => {
  const lines = ['- a [link](https://example.com "title") <b>x</b> `code` **bold**', '+ a [link](https://evil.example "title") <i>x</i> `code` **bold** end', '+ [//]: # (hidden)', '- \u202Eflip'];
  const text = (kinds: string[]) => readableDiff(lines).flatMap((row) => (row.kind === 'gap' ? [] : row.parts.filter((part) => kinds.includes(part.kind)).map((part) => part.text))).join('');
  assert.equal(text(['same', 'del']).replace(/\s/g, ''), 'a[link](https://example.com"title")<b>x</b>`code`**bold**\u202Eflip'.replace(/\s/g, ''));
  assert.equal(text(['same', 'add']).replace(/\s/g, ''), 'a[link](https://evil.example"title")<i>x</i>`code`**bold**end[//]:#(hidden)'.replace(/\s/g, ''));
});

test('one new word stands out in a very long line', () => {
  const words = Array.from({ length: 1500 }, (_, i) => `w${i}`);
  const [row] = readableDiff([`- ${words.join(' ')}`, `+ ${[...words.slice(0, 700), 'not', ...words.slice(700)].join(' ')}`]);
  assert.ok(row && row.kind === 'edit');
  assert.deepEqual(row.parts.filter((part) => part.kind !== 'same').map((part) => part.text.trim()), ['not']);
});

test('two edits far apart in a very long line are marked, and nothing else is', () => {
  const words = Array.from({ length: 2400 }, (_, i) => `w${i % 40}`);
  const [row] = readableDiff([`- ${['old', ...words].join(' ')}`, `+ ${['new', ...words.slice(0, 2300), 'not', ...words.slice(2300)].join(' ')}`]);
  assert.ok(row && row.kind === 'edit' && !row.whole);
  assert.deepEqual(row.parts.filter((part) => part.kind !== 'same').map((part) => `${part.kind}:${part.text.trim()}`), ['del:old', 'add:new', 'add:not']);
});

test('a line with too many edits says that its words are not marked', () => {
  const side = (word: string) => Array.from({ length: 3000 }, (_, i) => (i % 2 ? 'same' : `${word}${i}`)).join(' ');
  const [row] = readableDiff([`- ${side('a')}`, `+ ${side('b')}`]);
  assert.ok(row && row.kind === 'edit' && row.whole);
  assert.deepEqual(row.parts.map((part) => part.kind), ['del', 'add']);
});

test('the parts always rebuild both lines, whatever the edit', () => {
  let seed = 11;
  const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  const bits = ['a', 'b', 'c', 'كلمة', 'not', '5', '.', ' - '];
  for (let round = 0; round < 3000; round += 1) {
    const line = () => Array.from({ length: next(14) }, () => bits[next(bits.length)]!).join(next(2) ? ' ' : '');
    const [before, after] = [`same ${line()} words`, `same ${line()} words`];
    const rows = readableDiff([`- ${before}`, `+ ${after}`]).flatMap((row) => (row.kind === 'gap' ? [] : row.parts));
    const side = (kinds: string[]) => rows.filter((part) => kinds.includes(part.kind)).map((part) => part.text).join('');
    assert.equal(side(['same', 'del']), before);
    assert.equal(side(['same', 'add']), after);
  }
});

test('lines find their partners in a large block too', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `row number ${i} of the big list`);
  const rows = readableDiff([...lines.map((line) => `- ${line}`), ...lines.map((line, i) => `+ ${line}${i === 60 ? ' never' : ''}`)]);
  assert.equal(rows.length, 120);
  assert.deepEqual(rows.flatMap((row) => (row.kind === 'gap' ? [] : row.parts.filter((part) => part.kind !== 'same').map((part) => part.text.trim()))), ['never']);
});

test('an edited fence still opens and closes its code', () => {
  assert.deepEqual(read('- ```js', '+ ```ts', '  # still code', '  ```', '  # Title'), ['-code:[-```js-]', '+code:[+```ts+]', ' code:# still code', ' code:```', ' heading:Title']);
  assert.deepEqual(read('- ```ts first example', '+ ```ts second example', '  # still code', '  ```', '  # Title'), ['~code:```ts [-first-][+second+] example', ' code:# still code', ' code:```', ' heading:Title']);
  assert.deepEqual(read('  ~~~', '  ```', '  # still code', '  ~~~', '  # Title'), [' code:~~~', ' code:```', ' code:# still code', ' code:~~~', ' heading:Title']);
});

test('a code block that was taken out is read as code to its end', () => {
  assert.deepEqual(read('- ```sh', '- # comment', '- ```', '+ # New title', '  # Title'), ['-code:[-```sh-]', '-code:[-# comment-]', '-code:[-```-]', '+heading:[+New title+]', ' heading:Title']);
});

test('a line ending that changed and a line of unseen characters are not empty', () => {
  assert.deepEqual(read('- same words here', '+ same words here\r'), ['~text:same words here[+\r+]']);
  assert.deepEqual(read('- same words\r', '+ same words now\r'), ['~text:same words[+ now+]']);
  assert.deepEqual(read('+ \u200B\u00A0'), ['+text:[+\u200B\u00A0+]']);
});

test('a very long line is compared whole', () => {
  const long = (word: string) => Array.from({ length: 5000 }, (_, i) => `${word}${i}`).join(' ');
  assert.equal(readableDiff([`- ${long('a')}`, `+ ${long('b')}`]).length, 2);
});
