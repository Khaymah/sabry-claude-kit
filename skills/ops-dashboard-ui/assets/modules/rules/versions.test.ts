import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillValues, nextVersion, type Rule } from './versions.ts';

const input = { title: 'A', depts: [], blocks: [], ack: true };
const change = { publish: true, note: '', again: true, by: 'x', at: 1, id: 'L1' };
const live: Rule = { ...nextVersion(null, input, change), acks: { a: 1 } };

test('the first publish is version 1', () => assert.equal(live.version, 1));
test('asking again clears who agreed, not asking carries them over', () => {
  assert.deepEqual(nextVersion(live, input, change).acks, {});
  assert.deepEqual(nextVersion(live, input, { ...change, again: false }).acks, { a: 2 });
});
test('someone who agreed on an older version does not count as agreed', () => assert.deepEqual(nextVersion({ ...live, version: 3 }, input, { ...change, again: false }).acks, { a: 1 }));
test('a draft changes no version and no agreement', () => {
  const draft = nextVersion(live, input, { ...change, publish: false });
  assert.deepEqual([draft.version, draft.state, draft.acks, draft.history.length], [1, 'draft', { a: 1 }, 1]);
});
test('known values are filled, unknown ones stay as written', () => assert.deepEqual(fillValues('in {days} of {x}', { days: '3' }), [{ text: 'in ', live: false }, { text: '3', live: true }, { text: ' of ', live: false }, { text: '{x}', live: false }]));
