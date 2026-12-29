import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { intlLocale } from '@/lib/intlLocale';

export interface BulkActionBarProps {
  count: number;
  total?: number;
  onSelectAll?: () => void;
  onClear: () => void;
  children: ReactNode;
}

export function BulkActionBar({ count, total, onSelectAll, onClear, children }: BulkActionBarProps) {
  const { t } = useTranslation();
  if (count === 0) return null;
  const format = new Intl.NumberFormat(intlLocale());
  return (
    <div
      role="toolbar"
      aria-label={t('bulk.toolbar')}
      className="flex min-h-11 flex-wrap items-center gap-1.5 rounded-xl border border-primary-text/40 bg-primary-text/10 px-2.5 py-1.5 text-[13px] text-foreground"
    >
      <span role="status" className="font-semibold text-primary-text">
        <bdi aria-hidden className="flex size-7 items-center justify-center rounded-full bg-primary-text/15 md:hidden">{format.format(count)}</bdi>
        <bdi className="max-md:sr-only">{t('bulk.selected', { count, formatted: format.format(count) })}</bdi>
      </span>
      {onSelectAll && total !== undefined && total > count ? (
        <button type="button" onClick={onSelectAll} className="text-xs text-primary-text underline-offset-2 hover:underline">
          {t('bulk.selectAll', { total: format.format(total) })}
        </button>
      ) : null}
      <span className="ms-auto" aria-hidden />
      <div className="flex flex-wrap items-center gap-1">{children}</div>
      <button
        type="button"
        onClick={onClear}
        aria-label={t('bulk.clear')}
        title={t('bulk.clear')}
        className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-primary-text/20 hover:text-strong"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
