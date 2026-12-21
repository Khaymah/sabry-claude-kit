import { useTranslation } from 'react-i18next';
import X from 'lucide-react/dist/esm/icons/x.mjs';

export interface ActiveFilter {
  key: string;
  label: string;
  onRemove: () => void;
}

export interface ActiveFiltersProps {
  filters: ReadonlyArray<ActiveFilter>;
  onClearAll: () => void;
}

export function ActiveFilters({ filters, onClearAll }: ActiveFiltersProps) {
  const { t } = useTranslation();
  if (filters.length === 0) return null;
  return (
    <div role="list" aria-label={t('filters.active')} className="flex flex-wrap items-center gap-1">
      {filters.map((filter) => (
        <span
          role="listitem"
          key={filter.key}
          className="inline-flex min-h-7 items-center gap-0.5 rounded-full border border-primary-text/40 bg-primary-text/10 ps-2.5 pe-1 text-xs text-primary-text"
        >
          <span className="max-w-[220px] truncate">{filter.label}</span>
          <button
            type="button"
            onClick={filter.onRemove}
            aria-label={t('filters.remove', { filter: filter.label })}
            className="flex size-5 items-center justify-center rounded-full hover:bg-primary-text/20 focus-visible:outline-2"
          >
            <X className="size-3" aria-hidden />
          </button>
        </span>
      ))}
      <button type="button" onClick={onClearAll} className="min-h-7 rounded-full px-2 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
        {t('filters.clearAll')}
      </button>
    </div>
  );
}
