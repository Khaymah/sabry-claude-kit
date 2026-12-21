import i18n from '@/i18n';

export function intlLocale(): string {
  const lang = i18n.resolvedLanguage ?? i18n.language ?? 'en';
  return lang.startsWith('ar') ? 'ar-EG-u-nu-latn' : 'en-GB';
}
