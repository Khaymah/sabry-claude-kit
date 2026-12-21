import { intlLocale } from '@/lib/intlLocale';

function readNumber(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

export function formatCompact(value: unknown): string | undefined {
  const n = readNumber(value);
  return n === undefined ? undefined : new Intl.NumberFormat(intlLocale()).format(n);
}
