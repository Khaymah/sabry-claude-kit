import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterReport } from '@/components/filters';
import { Button } from '@/components/ui/button';

interface Reported {
  count: number;
  clear: () => void;
}

export function useFilterReports(region: RefObject<HTMLDivElement | null>) {
  const [reported, setReported] = useState<Reported[]>([]);
  const focus = useRef<{ key: string | null; at: number } | null>(null);
  const filters = useCallback((count: number, clear: () => void) => {
    const entry = { count, clear };
    setReported((now) => [...now, entry]);
    return () => setReported((now) => now.filter((x) => x !== entry));
  }, []);
  const removed = useCallback((key: string | null) => {
    const pills = [...(region.current?.querySelectorAll<HTMLElement>('[data-pill]') ?? [])];
    focus.current = { key, at: pills.findIndex((x) => x.dataset.pill === key) };
  }, [region]);
  useEffect(() => {
    const asked = focus.current;
    if (!asked) return;
    const pills = [...(region.current?.querySelectorAll<HTMLElement>('[data-pill]') ?? [])];
    if (asked.key === null ? pills.length : pills.some((x) => x.dataset.pill === asked.key)) return;
    focus.current = null;
    (pills[asked.at]?.querySelector('button') ?? region.current?.querySelector<HTMLElement>('[data-filter-trigger]'))?.focus();
  });
  const report = useMemo<FilterReport>(() => ({ filters, removed }), [filters, removed]);
  return { report, count: reported.reduce((sum, x) => sum + x.count, 0), clear: () => reported.forEach((x) => x.clear()) };
}

export function useEmptyText({ searched, filtered, emptyText, onClear }: { searched: boolean; filtered: boolean; emptyText?: string; onClear: () => void }): ReactNode {
  const { t } = useTranslation();
  if (!searched && !filtered) return emptyText ?? t('dataTable.noData');
  return (
    <span className="flex flex-col items-center gap-1.5">
      {t(searched ? (filtered ? 'smart.emptyBoth' : 'smart.emptySearch') : 'smart.emptyFilters')}
      <Button variant="outline" size="sm" className="h-9 max-md:h-10" onClick={onClear}>{t('filters.clearAll')}</Button>
    </span>
  );
}
