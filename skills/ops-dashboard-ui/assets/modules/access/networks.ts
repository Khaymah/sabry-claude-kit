export const MIN_PREFIX = 8;

export function ipNumber(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((sum, p) => sum * 256 + Number(p), 0);
}

function rangeOf(entry: string): [number, number] | null {
  const [ip, prefix, ...rest] = entry.trim().split('/');
  const start = ipNumber(ip ?? '');
  if (start === null || rest.length || (prefix !== undefined && !/^\d{1,2}$/.test(prefix))) return null;
  const bits = prefix === undefined ? 32 : Number(prefix);
  if (bits > 32) return null;
  const size = 2 ** (32 - bits);
  const first = Math.floor(start / size) * size;
  return [first, first + size - 1];
}

export type EntryProblem = 'form' | 'wide' | 'twice';
export function entryProblem(entry: string, others: string[] = []): EntryProblem | null {
  if (!rangeOf(entry)) return 'form';
  if (entry.includes('/') && Number(entry.split('/')[1]) < MIN_PREFIX) return 'wide';
  return others.includes(entry.trim()) ? 'twice' : null;
}

export function ipAllowed(ip: string, entries: string[]): boolean {
  const at = ipNumber(ip);
  if (at === null) return false;
  return entries.some((entry) => {
    const range = rangeOf(entry);
    return range !== null && at >= range[0] && at <= range[1];
  });
}
