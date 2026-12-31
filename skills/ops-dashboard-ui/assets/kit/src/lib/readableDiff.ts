export type PartKind = 'same' | 'add' | 'del';

export interface DiffPart {
  kind: PartKind;
  text: string;
}

export type DiffBlockType =
  | { type: 'heading'; level: number; mark: string }
  | { type: 'quote'; mark: string }
  | { type: 'list'; mark: string; depth: number }
  | { type: 'rule' | 'table' | 'code' | 'text' | 'blank' };

export type DiffRow = { kind: 'gap'; count: number } | { kind: 'same' | 'add' | 'del' | 'edit'; block: DiffBlockType; parts: DiffPart[]; whole?: boolean };

const GAP = /^ {2}\.\.\. (\d+) unchanged lines$/;
const FENCE = /^\s*(```|~~~)/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(?:\[([ xX])\]\s+)?/;
const MAX_EDITS = 1_000;
const MAX_PAIRS = 2_500;
const REACH = 40;
const ALIKE = 0.4;

const tokensOf = (text: string) => text.match(/[\p{L}\p{M}\p{N}]+|\*\*|\s+|[^\s]/gu) ?? [];
const isWord = (token: string) => /[\p{L}\p{N}]/u.test(token);

interface Reading {
  block: DiffBlockType;
  mark: string;
  rest: string;
}

function readLine(text: string, inCode: boolean): Reading {
  const whole = (type: 'rule' | 'table' | 'code' | 'text' | 'blank'): Reading => ({ block: { type }, mark: '', rest: text });
  if (inCode) return whole('code');
  if (/^[ \t]*$/.test(text)) return whole('blank');
  const heading = /^\s{0,3}(#{1,6})\s+/.exec(text);
  if (heading) return { block: { type: 'heading', level: heading[1]!.length, mark: heading[1]! }, mark: heading[0], rest: text.slice(heading[0].length) };
  if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(text) || /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(text)) return whole('rule');
  const list = LIST.exec(text);
  if (list) {
    const mark = list[3] === undefined ? (/\d/.test(list[2]!) ? list[2]! : '•') : list[3] === ' ' ? '☐' : '☑';
    return { block: { type: 'list', mark, depth: Math.min(Math.floor(list[1]!.replace(/\t/g, '  ').length / 2), 6) }, mark: list[0], rest: text.slice(list[0].length) };
  }
  const quote = /^\s{0,3}>\s?/.exec(text);
  if (quote) return { block: { type: 'quote', mark: '>' }, mark: quote[0], rest: text.slice(quote[0].length) };
  return /^\s*\|.*\|\s*$/.test(text) ? whole('table') : whole('text');
}

function joined(parts: DiffPart[]): DiffPart[] {
  const out: DiffPart[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (last?.kind === part.kind) last.text += part.text;
    else out.push({ ...part });
  }
  return out;
}

function gathered(parts: DiffPart[]): DiffPart[] {
  const out: DiffPart[] = [];
  let del = '';
  let add = '';
  const flush = () => {
    if (del) out.push({ kind: 'del', text: del });
    if (add) out.push({ kind: 'add', text: add });
    del = '';
    add = '';
  };
  parts.forEach((part, at) => {
    const between = part.kind === 'same' && !part.text.trim() && at > 0 && at < parts.length - 1 && del && add;
    if (part.kind === 'del') del += part.text;
    else if (part.kind === 'add') add += part.text;
    else if (between) {
      del += part.text;
      add += part.text;
    } else {
      flush();
      out.push(part);
    }
  });
  flush();
  return joined(out);
}

function wordDiff(before: string, after: string): DiffPart[] | null {
  const left = tokensOf(before);
  const right = tokensOf(after);
  const shorter = Math.min(left.length, right.length);
  let head = 0;
  while (head < shorter && left[head] === right[head]) head += 1;
  let tail = 0;
  while (tail < shorter - head && left[left.length - 1 - tail] === right[right.length - 1 - tail]) tail += 1;
  const start: DiffPart[] = head ? [{ kind: 'same', text: left.slice(0, head).join('') }] : [];
  const end: DiffPart[] = tail ? [{ kind: 'same', text: left.slice(left.length - tail).join('') }] : [];
  const middle = middleDiff(left.slice(head, left.length - tail), right.slice(head, right.length - tail));
  return middle && gathered(joined([...start, ...middle, ...end]));
}

function middleDiff(a: string[], b: string[]): DiffPart[] | null {
  const trace: Int32Array[] = [];
  const most = Math.min(a.length + b.length, MAX_EDITS);
  const far = new Int32Array(2 * most + 3);
  const at = most + 1;
  let edits = 0;
  let done = false;
  for (; edits <= most; edits += 1) {
    trace.push(far.slice(at - edits - 1, at + edits + 2));
    for (let k = -edits; k <= edits; k += 2) {
      let x = k === -edits || (k !== edits && far[at + k - 1]! < far[at + k + 1]!) ? far[at + k + 1]! : far[at + k - 1]! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      far[at + k] = x;
      if (x >= a.length && x - k >= b.length) done = true;
    }
    if (done) break;
  }
  if (!done) return null;
  const parts: DiffPart[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = edits; d >= 0; d -= 1) {
    const held = trace[d]!;
    const reach = (k: number) => held[k + d + 1]!;
    const k = x - y;
    const added = k === -d || (k !== d && reach(k - 1) < reach(k + 1));
    const fromX = d === 0 ? 0 : added ? reach(k + 1) : reach(k - 1);
    const fromY = d === 0 ? 0 : fromX - (added ? k + 1 : k - 1);
    while (x > fromX && y > fromY) {
      x -= 1;
      y -= 1;
      parts.push({ kind: 'same', text: a[x]! });
    }
    if (d === 0) break;
    if (added) parts.push({ kind: 'add', text: b[y - 1]! });
    else parts.push({ kind: 'del', text: a[x - 1]! });
    x = fromX;
    y = fromY;
  }
  return parts.reverse();
}

function alike(before: string, after: string): number {
  const words = (text: string) => tokensOf(text.toLowerCase()).filter(isWord);
  const left = words(before);
  const right = words(after);
  if (!left.length || !right.length) return 0;
  const counts = new Map<string, number>();
  for (const word of left) counts.set(word, (counts.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of right) {
    const held = counts.get(word) ?? 0;
    if (held > 0) {
      shared += 1;
      counts.set(word, held - 1);
    }
  }
  return (2 * shared) / (left.length + right.length);
}

function pairsOf(before: string[], after: string[]): Map<number, number> {
  const pairs = new Map<number, number>();
  if (!before.length || !after.length) return pairs;
  if (before.length * after.length > MAX_PAIRS) {
    let from = 0;
    before.forEach((left, at) => {
      let best = ALIKE;
      let found = -1;
      for (let to = from; to < Math.min(after.length, from + REACH); to += 1) {
        const value = alike(left, after[to]!);
        if (value > best) {
          best = value;
          found = to;
        }
        if (value === 1) break;
      }
      if (found < 0) return;
      pairs.set(at, found);
      from = found + 1;
    });
    return pairs;
  }
  const score = before.map((left) => after.map((right) => { const value = alike(left, right); return value >= ALIKE ? value : 0; }));
  const best = Array.from({ length: before.length + 1 }, () => new Float64Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, score[i]![j]! > 0 ? score[i]![j]! + best[i + 1]![j + 1]! : 0);
  }
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (score[i]![j]! > 0 && best[i]![j] === score[i]![j]! + best[i + 1]![j + 1]!) pairs.set(i++, j++);
    else if (best[i]![j] === best[i + 1]![j]) i += 1;
    else j += 1;
  }
  return pairs;
}

export function readableDiff(lines: string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  const code = { old: '', now: '' };
  let removed: string[] = [];
  let added: string[] = [];

  const fenced = (text: string, side: 'old' | 'now') => code[side] !== '' || FENCE.test(text);
  const pass = (text: string, side: 'old' | 'now') => {
    const fence = FENCE.exec(text)?.[1];
    if (fence && (code[side] === '' || code[side] === fence)) code[side] = code[side] ? '' : fence;
  };
  const whole = (kind: 'same' | 'add' | 'del', line: string) => {
    const text = line.replace(/\r$/, '');
    const { block, rest } = readLine(text, fenced(text, kind === 'del' ? 'old' : 'now'));
    rows.push({ kind, block, parts: rest ? [{ kind, text: rest }] : [] });
    if (kind !== 'add') pass(text, 'old');
    if (kind !== 'del') pass(text, 'now');
  };
  const edited = (first: string, second: string) => {
    const ends = first.endsWith('\r') && second.endsWith('\r');
    const before = ends ? first.slice(0, -1) : first;
    const after = ends ? second.slice(0, -1) : second;
    const old = readLine(before, fenced(after, 'now'));
    const now = readLine(after, fenced(after, 'now'));
    const sameMark = old.mark === now.mark;
    const block: DiffBlockType = !sameMark && now.block.type === 'list' ? { type: 'text' } : now.block;
    const [was, is] = sameMark ? [old.rest, now.rest] : [before, after];
    const parts = wordDiff(was, is);
    rows.push(parts ? { kind: 'edit', block, parts } : { kind: 'edit', block, whole: true, parts: [{ kind: 'del', text: was }, { kind: 'add', text: is }] });
    pass(before, 'old');
    pass(after, 'now');
  };
  const settle = () => {
    const pairs = pairsOf(removed, added);
    let next = 0;
    removed.forEach((before, at) => {
      const partner = pairs.get(at);
      if (partner === undefined) return whole('del', before);
      while (next < partner) whole('add', added[next++]!);
      edited(before, added[partner]!);
      next = partner + 1;
    });
    while (next < added.length) whole('add', added[next++]!);
    removed = [];
    added = [];
  };

  for (const line of lines) {
    const mark = line[0];
    const text = line.slice(2);
    if (mark === '-') {
      if (added.length) settle();
      removed.push(text);
    } else if (mark === '+') added.push(text);
    else {
      settle();
      const gap = GAP.exec(line);
      if (gap) {
        rows.push({ kind: 'gap', count: Number(gap[1]) });
        code.old = '';
        code.now = '';
      } else whole('same', text);
    }
  }
  settle();
  return rows;
}
