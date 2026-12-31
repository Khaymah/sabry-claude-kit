import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inlineMarks } from './inlineMarks.ts';

const show = (...parts: Array<[('same' | 'add' | 'del'), string]>) => inlineMarks(parts.map(([kind, text]) => ({ kind, text }))).map((run) => `${run.kind[0]}${run.bold ? 'b' : ''}${run.code ? 'c' : ''}:${run.text}`);

test('bold and code lose their marks and keep their words', () => {
  assert.deepEqual(show(['same', 'a **big** `x**y` end']), ['s:a ', 'sb:big', 's: ', 'sc:x**y', 's: end']);
});

test('formatting runs through a changed word', () => {
  assert.deepEqual(show(['same', '**the '], ['del', 'old'], ['add', 'new'], ['same', ' word** end']), ['sb:the ', 'db:old', 'ab:new', 'sb: word', 's: end']);
});

test('a mark that was added or removed itself stays in sight', () => {
  assert.deepEqual(show(['same', 'keep '], ['add', '**'], ['same', 'this'], ['add', '**']), ['s:keep ', 'a:**', 's:this', 'a:**']);
});

test('new words bring their own formatting', () => {
  assert.deepEqual(show(['add', 'use `AppId` and **more**']), ['a:use ', 'ac:AppId', 'a: and ', 'ab:more']);
  assert.deepEqual(show(['same', 'state: '], ['del', 'none'], ['add', '**done** on `main`'], ['same', ' **now**']), ['s:state: ', 'd:none', 'ab:done', 'a: on ', 'ac:main', 's: ', 'sb:now']);
  assert.deepEqual(show(['add', 'one ** alone']), ['a:one ** alone']);
});

test('stars and ticks that are not around words stay in sight', () => {
  for (const text of ['Write(src/**/*.ts) Read(docs/**/*.md)', 'a**b**c', '``', '****', '** a **', 'x `` y', '```js', '2**3 and 4**5', '`a']) assert.deepEqual(show(['same', text]), [`s:${text}`]);
  assert.deepEqual(show(['same', 'a'], ['add', '``']), ['s:a', 'a:``']);
});

test('whatever the text, what shows is the text, less the marks around bold and code', () => {
  let seed = 7;
  const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  const bits = ['**', '`', '*', ' ', 'a', 'كلمة', '/', '.', '(', ')', 'not', '5', '``', '-', '|', '\u202E'];
  for (let round = 0; round < 6000; round += 1) {
    const parts = Array.from({ length: 1 + next(4) }, () => ({ kind: (['same', 'add', 'del'] as const)[next(3)]!, text: Array.from({ length: 1 + next(9) }, () => bits[next(bits.length)]!).join('') }));
    const source = parts.map((part) => part.text).join('');
    const runs = inlineMarks(parts);
    let at = 0;
    for (const run of runs) for (const char of run.text) {
      while (source[at] !== char && /[*`]/.test(source[at] ?? '')) at += 1;
      assert.equal(source.startsWith(char, at), true, JSON.stringify([parts, runs]));
      at += char.length;
    }
    assert.match(source.slice(at), /^[*`]*$/);
    const dropped = source.length - runs.reduce((sum, run) => sum + run.text.length, 0);
    if (dropped > 0) assert.ok(runs.some((run) => (run.bold || run.code) && run.text.trim()), JSON.stringify([parts, runs]));
    for (const kind of ['same', 'add', 'del'] as const) if (parts.some((part) => part.kind === kind && /[^*`]/.test(part.text))) assert.ok(runs.some((run) => run.kind === kind));
  }
});

test('sixteen thousand marks are read at once', () => {
  const before = performance.now();
  inlineMarks([{ kind: 'same', text: '`a'.repeat(16_000) }]);
  assert.ok(performance.now() - before < 200);
});

test('a mark without a partner is text', () => {
  assert.deepEqual(show(['same', '2 ** 3 and `open']), ['s:2 ** 3 and `open']);
});
