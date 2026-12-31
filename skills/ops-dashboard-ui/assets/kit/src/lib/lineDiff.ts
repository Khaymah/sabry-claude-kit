const MAX_CELLS = 4_000_000;
const CONTEXT = 3;

interface Line {
  mark: ' ' | '-' | '+';
  text: string;
}

const linesOf = (text: string) => (text === '' ? [] : text.split('\n'));

function middle(a: string[], b: string[]): Line[] {
  if (a.length * b.length > MAX_CELLS) {
    // shortcut: very different large texts show as remove-all then add-all, switch to a Myers diff if that gets in the way
    return [...a.map((text) => ({ mark: '-' as const, text })), ...b.map((text) => ({ mark: '+' as const, text }))];
  }
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const lines: Line[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ mark: ' ', text: a[i]! });
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && common[i + 1]![j]! >= common[i]![j + 1]!)) lines.push({ mark: '-', text: a[i++]! });
    else lines.push({ mark: '+', text: b[j++]! });
  }
  return lines;
}

function collapsed(lines: Line[]): string[] {
  const near = lines.map(() => false);
  lines.forEach((line, at) => {
    if (line.mark !== ' ') near.fill(true, Math.max(0, at - CONTEXT), at + CONTEXT + 1);
  });
  const out: string[] = [];
  let skipped = 0;
  const flush = () => {
    if (skipped) out.push(`  ... ${skipped} unchanged lines`);
    skipped = 0;
  };
  lines.forEach((line, at) => {
    if (near[at]) {
      flush();
      out.push(`${line.mark} ${line.text}`);
    } else skipped += 1;
  });
  flush();
  return out;
}

export function lineDiff(before: string, after: string): string[] {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const same = (text: string): Line => ({ mark: ' ', text });
  return collapsed([...a.slice(0, start).map(same), ...middle(a.slice(start, a.length - end), b.slice(start, b.length - end)), ...a.slice(a.length - end).map(same)]);
}
