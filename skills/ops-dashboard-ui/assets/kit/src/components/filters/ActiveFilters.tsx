import { useContext, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { Truncate } from '@/components/shared/Truncate';
import { FilterReportContext, FilterSlotContext } from './filterSlot';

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
  const slot = useContext(FilterSlotContext);
  const report = useContext(FilterReportContext);
  const id = useId();
  const claim = slot?.claimPills;
  useLayoutEffect(() => claim?.(id), [claim, id]);
  const carried = slot && (!claim || slot.pillsOwner === id) ? slot : null;
  const latest = useRef(onClearAll);
  useEffect(() => {
    latest.current = onClearAll;
  });
  const own = filters.length;
  const tell = report?.filters;
  useLayoutEffect(() => tell?.(own, () => latest.current()), [tell, own]);
  const all = carried ? [...filters, ...carried.pills] : filters;
  if (all.length === 0) return null;
  const clearAll = () => {
    report?.removed(null);
    onClearAll();
    carried?.clear();
  };
  return (
    <div role="list" aria-label={t('filters.active')} className="flex flex-wrap items-center gap-1">
      {all.map((filter) => (
        <span
          role="listitem"
          key={filter.key}
          data-pill={filter.key}
          className="inline-flex min-h-7 items-center gap-0.5 rounded-full border border-primary-text/40 bg-primary-text/10 ps-2.5 pe-1 text-xs text-primary-text"
        >
          <Truncate className="max-w-[220px]">{filter.label}</Truncate>
          <button
            type="button"
            onClick={() => { report?.removed(filter.key); filter.onRemove(); }}
            aria-label={t('filters.remove', { filter: filter.label })}
            className="flex size-5 shrink-0 max-md:size-10 items-center justify-center rounded-full hover:bg-primary-text/20 focus-visible:outline-2"
          >
            <X className="size-3" aria-hidden />
          </button>
        </span>
      ))}
      <button type="button" onClick={clearAll} className="min-h-7 max-md:min-h-10 rounded-full px-2 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
        {t('filters.clearAll')}
      </button>
    </div>
  );
}
