import type { DiffPart, PartKind } from './readableDiff.ts';

export interface InlineRun {
  kind: PartKind;
  text: string;
  bold: boolean;
  code: boolean;
}

interface Piece {
  kind: PartKind;
  part: number;
  text: string;
}

const BEFORE_BOLD = /^$|[\s([{"'«“‘:،,\-–—]$/u;
const AFTER_BOLD = /^$|^[\s)\]}"'»”’.,;:!?،؛؟\-–—]/u;
const STARTS_WORD = /^[\p{L}\p{N}"'«“(`]/u;
const ENDS_WORD = /[\p{L}\p{N}\p{M}"'»”).!?؟%`]$/u;

const pieces = (parts: DiffPart[]): Piece[] =>
  parts.flatMap(({ kind, text }, part) => (text.match(/`+|\*+|[^*`]+/g) ?? []).map((piece) => ({ kind, part: kind === 'same' ? -1 : part, text: piece })));

function pairsOf(all: Piece[], mark: string, opens: (at: number) => boolean, closes: (at: number) => boolean): Array<[number, number]> {
  let seen = 0;
  const written = all.map((piece) => (seen += piece.text.trim() ? 1 : 0));
  const waiting = new Map<number, number>();
  const pairs: Array<[number, number]> = [];
  all.forEach((piece, at) => {
    if (piece.text !== mark) return;
    const from = waiting.get(piece.part);
    if (from !== undefined && written[at - 1]! > written[from]! && closes(at)) {
      pairs.push([from, at]);
      waiting.delete(piece.part);
    } else if (opens(at)) waiting.set(piece.part, at);
  });
  return pairs;
}

export function inlineMarks(parts: DiffPart[]): InlineRun[] {
  const all = pieces(parts);
  const near = (at: number, step: 1 | -1) => {
    const other: PartKind = all[at]!.kind === 'del' ? 'add' : 'del';
    let to = at + step;
    while (all[to]?.kind === other) to += step;
    return all[to]?.text ?? '';
  };
  const inside = (pairs: Array<[number, number]>) => {
    const depth = new Int8Array(all.length);
    for (const [from, to] of pairs) depth.fill(1, from + 1, to);
    return depth;
  };
  const ticks = pairsOf(all, '`', () => true, () => true);
  const code = inside(ticks);
  const stars = pairsOf(
    all,
    '**',
    (at) => !code[at] && BEFORE_BOLD.test(near(at, -1)) && STARTS_WORD.test(near(at, 1)),
    (at) => !code[at] && ENDS_WORD.test(near(at, -1)) && AFTER_BOLD.test(near(at, 1)),
  );
  const bold = inside(stars);
  const marks = new Set([...ticks, ...stars].flat());
  const runs: InlineRun[] = [];
  all.forEach((piece, at) => {
    if (marks.has(at)) return;
    const last = runs.at(-1);
    const look = { bold: bold[at] === 1, code: code[at] === 1 };
    if (last && last.kind === piece.kind && last.bold === look.bold && last.code === look.code) last.text += piece.text;
    else runs.push({ kind: piece.kind, text: piece.text, ...look });
  });
  return runs;
}
