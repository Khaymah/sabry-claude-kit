import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findByIdentifier, identifierKind, passwordChecks, suggestUsername, usernameProblem } from './identity.ts';

const people = [
  { id: 'a', code: '1001', username: 'omar.n', email: 'omar@example.com', phone: '+20 1016262127' },
  { id: 'b', code: '1002', username: 'nour', email: 'nour@example.com', phone: '+966 514328195' },
];
test('tells the kind apart', () => assert.deepEqual([' 1001 ', '01016262127', 'omar@example.com', 'omar.n', '  '].map(identifierKind), ['code', 'phone', 'email', 'username', null]));
test('finds the same person by any identifier', () => {
  for (const value of ['1001', '١٠٠١', '01016262127', '+20 1016262127', '00201016262127', '٠١٠١٦٢٦٢١٢٧', 'OMAR@example.com', 'Omar.N ']) assert.equal(findByIdentifier(people, value)?.id, 'a', value);
  assert.equal(findByIdentifier(people, '+966514328195')?.id, 'b');
});
test('refuses what it does not know, short pieces of a phone and a phone two people share', () => {
  for (const value of ['', '9999', 'omar', '26262127']) assert.equal(findByIdentifier(people, value), undefined, value);
  assert.equal(findByIdentifier([people[0]!, { ...people[1]!, phone: '01016262127' }], '01016262127'), undefined);
});
test('gives a free username', () => {
  assert.equal(suggestUsername(people, 'nour@other.com'), 'nour2');
  assert.equal(usernameProblem(people, '12345'), 'form');
  assert.equal(usernameProblem(people, 'nour', 'b'), null);
  assert.equal(usernameProblem(people, 'nour'), 'taken');
});
test('checks the new password', () => {
  assert.ok(passwordChecks('abcdefg1', 'abcdefg1').every((c) => c.ok));
  assert.deepEqual(passwordChecks('abcdefgh', '').map((c) => c.ok), [true, false, false]);
});
