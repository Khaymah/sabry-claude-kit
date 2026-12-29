import { intlLocale } from './intlLocale';

export function formatDate(value: string | number | Date): string {
  return new Intl.DateTimeFormat(intlLocale(), { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(value));
}
