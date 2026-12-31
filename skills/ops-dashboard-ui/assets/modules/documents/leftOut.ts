const LIST_MARK = /^((?:[ \t]|>|[-*+][ \t])*)(?:\d{1,9}[.)]|[-*+] \[[ xX]\])(?=[ \t])/gm;

function countWords(text: string) {
  const counts = new Map<string, number>();
  for (const word of text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

export function leftOut(source: string, shown: string): boolean {
  const seen = countWords(shown);
  return [...countWords(source.replace(LIST_MARK, '$1'))].some(([word, times]) => times > (seen.get(word) ?? 0));
}
