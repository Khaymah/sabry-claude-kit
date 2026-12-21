import { useTranslation } from 'react-i18next';
import Languages from 'lucide-react/dist/esm/icons/languages.mjs';
import { Button } from '@/components/ui/button';
import { SUPPORTED_LANGUAGES, type SupportedLanguage } from '@/i18n';

interface LanguageSwitcherProps {
  className?: string;
  variant?: 'compact' | 'segmented';
  iconOnly?: boolean;
}

const LANG_LABELS: Record<SupportedLanguage, string> = {
  en: 'EN',
  ar: 'ع',
};

const LANG_FULL_LABELS: Record<SupportedLanguage, string> = {
  en: 'English',
  ar: 'العربية',
};

export function LanguageSwitcher({
  className,
  variant = 'compact',
  iconOnly = false,
}: LanguageSwitcherProps) {
  const { i18n, t } = useTranslation();
  const current = (i18n.resolvedLanguage ?? i18n.language ?? 'en') as SupportedLanguage;

  const setLang = (next: SupportedLanguage) => {
    if (next === current) return;
    void i18n.changeLanguage(next);
  };

  if (variant === 'segmented') {
    return (
      <div
        className={[
          'inline-flex items-center gap-1 rounded-xl border border-border bg-background/40 p-1',
          className ?? '',
        ].join(' ')}
        role="group"
        aria-label={t('common.language')}
      >
        {SUPPORTED_LANGUAGES.map((lng) => (
          <Button
            key={lng}
            type="button"
            size="sm"
            variant={current === lng ? 'secondary' : 'ghost'}
            onClick={() => setLang(lng)}
            aria-pressed={current === lng}
          >
            {LANG_FULL_LABELS[lng]}
          </Button>
        ))}
      </div>
    );
  }

  const next = current === 'en' ? 'ar' : 'en';

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={[
        iconOnly ? 'size-11 min-w-11 shrink-0 p-0' : '',
        className ?? '',
      ].join(' ')}
      onClick={() => setLang(next)}
      aria-label={`${t('common.language')}: ${LANG_FULL_LABELS[next]}`}
      title={`${t('common.language')}: ${LANG_FULL_LABELS[next]}`}
    >
      <Languages className="h-4 w-4" aria-hidden />
      <span className={['font-medium', iconOnly ? 'md:sr-only' : ''].join(' ')}>
        {LANG_LABELS[next]}
      </span>
    </Button>
  );
}
