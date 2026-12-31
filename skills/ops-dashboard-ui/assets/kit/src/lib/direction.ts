const ARABIC = /\p{Script=Arabic}/gu;
const LETTER = /\p{L}/gu;
const SHARE = 0.3;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

export const directionOf = (text: string): 'rtl' | 'auto' => {
  const arabic = count(text, ARABIC);
  return arabic > 0 && arabic / count(text, LETTER) >= SHARE ? 'rtl' : 'auto';
};
