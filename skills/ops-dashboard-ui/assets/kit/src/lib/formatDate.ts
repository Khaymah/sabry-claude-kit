import { intlLocale } from './intlLocale';

export function formatDate(value: string | number | Date): string {
  return new Intl.DateTimeFormat(intlLocale(), { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(value));
}

export function formatDay(day: string): string {
  return new Intl.DateTimeFormat(intlLocale(), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

export function formatTime(value: number | Date): string {
  return new Intl.DateTimeFormat(intlLocale(), { hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

export const formatDateTime = (value: string) => `${formatDate(value)} · ${formatTime(new Date(value))}`;

export const formatNumber = (value: number) => new Intl.NumberFormat(intlLocale()).format(value);

const STEPS: Array<[Intl.RelativeTimeFormatUnit, number]> = [['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000]];

export function ago(at: number, now = Date.now()): string {
  const gap = at - now;
  if (Math.abs(gap) > 30 * 86_400_000) return formatDate(at);
  const words = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' });
  const [unit, size] = STEPS.find(([, step]) => Math.abs(gap) >= step) ?? ['second', 1000];
  return words.format(unit === 'second' ? 0 : Math.round(gap / size), unit);
}
