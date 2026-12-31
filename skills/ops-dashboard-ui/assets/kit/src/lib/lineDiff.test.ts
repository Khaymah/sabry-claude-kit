import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineDiff } from './lineDiff.ts';

test('the same text has no changed line, a new one is all added, an emptied one all removed', () => {
  assert.deepEqual(lineDiff('# A\n- one', '# A\n- one'), ['  ... 2 unchanged lines']);
  assert.deepEqual(lineDiff('', '# A\n- one'), ['+ # A', '+ - one']);
  assert.deepEqual(lineDiff('# A\n- one', ''), ['- # A', '- - one']);
});

test('a changed line is removed then added, a new one leaves its neighbours alone', () => {
  assert.deepEqual(lineDiff('# A\n- one\n- two', '# A\n- uno\n- two'), ['  # A', '- - one', '+ - uno', '  - two']);
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nb\nx\nc'), ['  a', '  b', '+ x', '  c']);
});

test('lines far from a change are counted, three stay on each side', () => {
  const before = Array.from({ length: 20 }, (_, at) => `line ${at}`).join('\n');
  assert.deepEqual(lineDiff(before, before.replace('line 10', 'line ten')), ['  ... 7 unchanged lines', '  line 7', '  line 8', '  line 9', '- line 10', '+ line ten', '  line 11', '  line 12', '  line 13', '  ... 6 unchanged lines']);
});
