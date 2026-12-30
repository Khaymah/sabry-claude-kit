export type DiffKind = 'add' | 'del' | 'same' | 'hunk' | 'meta';

export function diffKinds(lines: string[], git: boolean): DiffKind[] {
  let inside = !git;
  return lines.map((line) => {
    if (git && line.startsWith('diff --git ')) {
      inside = false;
      return 'meta';
    }
    if (git && line.startsWith('@@')) {
      inside = true;
      return 'hunk';
    }
    if (!inside) return 'meta';
    return line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'same';
  });
}
