import { useTranslation } from 'react-i18next';
import { intlLocale } from '@/lib/intlLocale';
import { cn } from '@/lib/utils';
import { FILTER_CONTROL } from './styles';

export interface DateRangeFilterProps {
  from: string;
  to: string;
  onChange: (next: { from: string; to: string }) => void;
  className?: string;
}

export function DateRangeFilter({ from, to, onChange, className }: DateRangeFilterProps) {
  const { t } = useTranslation();
  const locale = intlLocale();
  return (
    <div role="group" aria-label={t('filters.dateRange')} className={cn('inline-flex flex-wrap items-center gap-1', className)}>
      <input
        type="date"
        lang={locale}
        aria-label={t('filters.from')}
        title={t('filters.from')}
        value={from}
        max={to || undefined}
        onChange={(event) => onChange({ from: event.target.value, to })}
        className={cn(FILTER_CONTROL, 'w-[136px] px-2')}
      />
      <span aria-hidden className="text-muted-foreground">
        –
      </span>
      <input
        type="date"
        lang={locale}
        aria-label={t('filters.to')}
        title={t('filters.to')}
        value={to}
        min={from || undefined}
        onChange={(event) => onChange({ from, to: event.target.value })}
        className={cn(FILTER_CONTROL, 'w-[136px] px-2')}
      />
    </div>
  );
}
