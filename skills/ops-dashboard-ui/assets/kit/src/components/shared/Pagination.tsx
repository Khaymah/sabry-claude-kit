import { useTranslation } from 'react-i18next';
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.mjs';
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.mjs';
import { intlLocale } from '@/lib/intlLocale';
import { Skeleton } from '@/components/skeleton';
import { PAGINATION_PAGE_SIZE_OPTIONS } from './paginationConstants';

export interface PaginationProps {
  page: number;
  limit: number;
  rowCount: number;
  isFetching: boolean;
  isFetched: boolean;
  onPrev: () => void;
  onNext: () => void;
  onPage?: (page: number) => void;
  totalCount?: number;
  pages?: number;
  range?: { from: number; to: number };
  foundCount?: number;
  hasPagination?: boolean;
  pageSizeOptions?: number[];
  onPageSizeChange?: (next: number) => void;
  previousLabel?: string;
  nextLabel?: string;
  hasPreviousPage?: boolean;
  hasNextPage?: boolean;
}

export function Pagination({
  page,
  limit,
  rowCount,
  isFetching,
  isFetched,
  onPrev,
  onNext,
  onPage,
  totalCount,
  pages,
  range,
  foundCount,
  hasPagination = true,
  pageSizeOptions = PAGINATION_PAGE_SIZE_OPTIONS,
  onPageSizeChange,
  previousLabel,
  nextLabel,
  hasPreviousPage,
  hasNextPage,
}: PaginationProps) {
  const { t } = useTranslation();

  // IMPORTANT: a page size larger than the total removes the paging buttons but keeps the size select, so the size can be lowered again.
  const sizeOnly = !hasPagination && Boolean(onPageSizeChange) && limit > Math.min(...pageSizeOptions);
  if (!hasPagination && !sizeOnly) return null;

  const prevDisabled =
    isFetching || !isFetched ||
    (hasPreviousPage !== undefined ? !hasPreviousPage : page <= 1);
  const nextDisabled =
    isFetching || !isFetched ||
    (hasNextPage !== undefined ? !hasNextPage : rowCount < limit);

  const safeTotal = typeof totalCount === 'number' && Number.isFinite(totalCount) ? totalCount : undefined;
  const totalPages = pages ?? (safeTotal !== undefined ? Math.ceil(safeTotal / limit) : undefined);
  const shownRowsOnPage = typeof foundCount === 'number' && Number.isFinite(foundCount) ? foundCount : rowCount;

  const summaryText = (() => {
    if (!isFetched) {
      return t('pagination.loadingState', { page });
    }
    if (rowCount === 0) {
      return t('pagination.noRowsThisPage');
    }
    if (safeTotal !== undefined && totalPages !== undefined) {
      return t('pagination.pageOf', { page, totalPages });
    }
    const results = t('pagination.resultCount', { count: shownRowsOnPage });
    if (page > 1) {
      return `${results} · ${t('pagination.pageOnly', { page })}`;
    }
    return results;
  })();

  const rangeText =
    isFetched && safeTotal !== undefined && rowCount > 0
      ? t('pagination.range', {
          from: new Intl.NumberFormat(intlLocale()).format(range?.from ?? (page - 1) * limit + 1),
          to: new Intl.NumberFormat(intlLocale()).format(range?.to ?? (page - 1) * limit + rowCount),
          total: new Intl.NumberFormat(intlLocale()).format(safeTotal),
        })
      : summaryText;

  const square =
    'flex size-8 items-center justify-center rounded-lg border border-input text-sm transition-colors disabled:pointer-events-none disabled:opacity-40';

  return (
    <div className="table-footer flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.75 text-[13px] text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {isFetched ? <span className="shrink-0">{rangeText}</span> : <span className="flex h-5 shrink-0 items-center"><Skeleton className="h-3 w-28" /></span>}
        {onPageSizeChange && (
          <label className="inline-flex shrink-0 items-center gap-1">
            <span className="text-xs">{t('pagination.pageSize')}</span>
            <select
              value={limit}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
              disabled={isFetching}
              className="h-8 rounded-lg border border-input bg-muted px-2 text-sm text-foreground"
            >
              {pageSizeOptions.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {sizeOnly ? null : (
      <div className="flex items-center gap-0.75">
        <button
          type="button"
          disabled={prevDisabled}
          onClick={onPrev}
          aria-label={previousLabel ?? t('pagination.previous')}
          title={previousLabel ?? t('pagination.previous')}
          className={`${square} hover:bg-accent`}
        >
          <ChevronRight className="size-4 ltr:rotate-180" aria-hidden />
        </button>

        {!isFetched && onPage && (
          <div className="hidden items-center gap-0.75 sm:flex" aria-hidden>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="size-8 rounded-lg" />
            ))}
          </div>
        )}
        {totalPages !== undefined && totalPages > 1 && onPage && (
          <div className="hidden items-center gap-0.75 sm:flex">
            {buildPages(page, totalPages).map((p, i) =>
              p === '...' ? (
                <span key={`dots-${i}`} className="px-1 text-muted-foreground/60">
                  ...
                </span>
              ) : (
                <button
                  key={p}
                  type="button"
                  disabled={isFetching}
                  aria-current={page === p ? 'page' : undefined}
                  onClick={() => onPage(p)}
                  className={`${square} ${page === p ? 'border-transparent bg-primary text-primary-foreground' : 'text-foreground hover:bg-accent'}`}
                >
                  {new Intl.NumberFormat(intlLocale(), { useGrouping: false }).format(p)}
                </button>
              ),
            )}
          </div>
        )}

        <button
          type="button"
          disabled={nextDisabled}
          onClick={onNext}
          aria-label={nextLabel ?? t('pagination.next')}
          title={nextLabel ?? t('pagination.next')}
          className={`${square} hover:bg-accent`}
        >
          <ChevronLeft className="size-4 ltr:rotate-180" aria-hidden />
        </button>
      </div>
      )}
    </div>
  );
}

function buildPages(page: number, totalPages: number): Array<number | '...'> {
  const pages: Array<number | '...'> = [];
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) pages.push(i);
  } else if (page <= 4) {
    for (let i = 1; i <= 5; i++) pages.push(i);
    pages.push('...', totalPages);
  } else if (page >= totalPages - 3) {
    pages.push(1, '...');
    for (let i = totalPages - 4; i <= totalPages; i++) pages.push(i);
  } else {
    pages.push(1, '...', page - 1, page, page + 1, '...', totalPages);
  }
  return pages;
}
