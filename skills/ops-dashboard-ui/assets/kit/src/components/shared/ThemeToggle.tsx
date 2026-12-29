import { useTranslation } from 'react-i18next';
import Moon from 'lucide-react/dist/esm/icons/moon.mjs';
import Sun from 'lucide-react/dist/esm/icons/sun.mjs';
import { Button } from '@/components/ui/button';
import { useTheme } from '@/context/useTheme';
import { originOf } from '@/lib/themeReveal';

interface ThemeToggleProps {
  className?: string;
  iconOnly?: boolean;
}

export function ThemeToggle({ className, iconOnly = false }: ThemeToggleProps) {
  const { mode, toggle } = useTheme();
  const { t } = useTranslation();
  const isLight = mode === 'light';

  const label = isLight ? t('theme.switchToDark') : t('theme.switchToLight');
  const shortLabel = isLight ? t('theme.dark') : t('theme.light');

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={[
        iconOnly ? 'size-11 min-w-11 shrink-0 p-0' : '',
        className ?? '',
      ].join(' ')}
      onClick={(event) => toggle(originOf(event))}
      aria-label={label}
      title={label}
    >
      {isLight ? <Moon className="h-4 w-4" aria-hidden /> : <Sun className="h-4 w-4" aria-hidden />}
      <span className={['font-medium', iconOnly ? 'md:sr-only' : ''].join(' ')}>{shortLabel}</span>
    </Button>
  );
}
