import i18n from '@/i18n';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export const say = (en: string, ar: string) => (i18n.resolvedLanguage === 'ar' ? ar : en);

export const DEMO = Boolean(import.meta.env.DEV || import.meta.env.VITE_DEMO);
