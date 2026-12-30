import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleCode, visibleProse } from './visible.ts';

test('identifiers and code show every hidden character, and keep tabs', () => {
  assert.equal(visibleCode('src/\u202Egpj.exe'), 'src/⟨U+202E⟩gpj.exe');
  assert.equal(visibleCode('\ta\u200Db\r\u2028\u3164'), '\ta⟨U+200D⟩b⟨U+000D⟩⟨U+2028⟩⟨U+3164⟩');
  assert.equal(visibleCode('\u{E0041}'), '⟨U+E0041⟩');
});

test('prose shows what reorders or hides text, and keeps what Arabic and emoji need', () => {
  assert.equal(visibleProse('a\u202Eb\u2066c\u200Bd\uFEFF'), 'a⟨U+202E⟩b⟨U+2066⟩c⟨U+200B⟩d⟨U+FEFF⟩');
  const kept = 'سطر\nآخر \u200C\u200D\u200E\u200F';
  assert.equal(visibleProse(kept), kept);
});

test('every invisible code point shows, one for each range', () => {
  const invisible = [0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180d, 0x180e, 0x180f, 0x2065, 0x2800, 0x3164, 0xfe00, 0xfe0f, 0xffa0, 0xfff0, 0xfff8, 0xe0000, 0xe0001, 0xe0002, 0xe001f, 0xe0041, 0xe0080, 0xe0100, 0xe01ef, 0xe0fff];
  for (const point of invisible) assert.equal(visibleCode(`a${String.fromCodePoint(point)}b`), `a⟨U+${point.toString(16).toUpperCase().padStart(4, '0')}⟩b`);
});

test('spaces other than the plain one, private-use and unassigned code points show', () => {
  const odd = [0x00a0, 0x1680, 0x2000, 0x2003, 0x200a, 0x202f, 0x205f, 0x3000, 0xe000, 0xf8ff, 0x0378, 0xffff, 0x1d159];
  for (const point of odd) assert.equal(visibleCode(`a${String.fromCodePoint(point)}b`), `a⟨U+${point.toString(16).toUpperCase().padStart(4, '0')}⟩b`);
  assert.equal(visibleCode('plain words\tand a tab\nسطر عربي'), 'plain words\tand a tab⟨U+000A⟩سطر عربي');
});

test('only the variation selector right after an emoji and the joiner inside an emoji stay hidden', () => {
  const emoji = '\u26A0\uFE0F \u{1F469}\u200D\u{1F4BB} \u{1F469}\u{1F3FD}\u200D\u{1F4BB} \u{1F3F3}\uFE0F\u200D\u{1F308}';
  assert.equal(visibleCode(emoji), emoji);
  assert.equal(visibleCode('\u26A0\uFE0F\uFE0F'), '\u26A0\uFE0F⟨U+FE0F⟩');
  assert.equal(visibleCode('\u{1F469}\u200Dx'), '\u{1F469}⟨U+200D⟩x');
  assert.equal(visibleCode('x\u200D\u{1F4BB}'), 'x⟨U+200D⟩\u{1F4BB}');
});
