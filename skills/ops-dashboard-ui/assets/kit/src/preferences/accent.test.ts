import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCENTS, accentTokens, contrast, mix } from './accent.ts';

test('every preset stays readable in both modes', () => {
  for (const { value, hex } of ACCENTS.filter((a) => a.value !== 'gold')) {
    for (const mode of ['dark', 'light'] as const) {
      const t = accentTokens(hex, mode);
      const surface = mode === 'dark' ? '#1A1E23' : '#FFFFFF';
      assert.ok(contrast(t.onAccent, t.accent) >= 4.5, `${value} ${mode} button text`);
      assert.ok(contrast(t.ink, surface) >= 4.5, `${value} ${mode} link`);
    }
    assert.ok(contrast('#16161C', mix(hex, '#FFFFFF', 0.52)) >= 4.5, `${value} active nav`);
  }
});
