import { cn } from '@/lib/utils';
import { Skeleton, SkeletonLine, SkeletonPill } from './Skeleton';

export function SectionSkeleton({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div aria-hidden className={cn('rounded-xl border border-border bg-surface p-2', className)}>
      <div className="flex h-5 items-center">
        <Skeleton className="h-3.5 w-28" />
      </div>
      <div className="mt-1.5 flex flex-col gap-1">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-5 items-center justify-between gap-1.5">
            <Skeleton className="h-2.5 w-20" />
            <Skeleton className={cn('h-3 w-28', i % 2 ? 'w-24' : 'w-32')} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function MetaCardSkeleton({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn('flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/40 px-2 py-1.5', className)}>
      <Skeleton className="size-11 shrink-0 rounded-full" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <SkeletonLine lineClassName="w-24" />
        <SkeletonPill className="w-20" />
      </div>
    </div>
  );
}

export function ListSkeleton({ rows = 5, className }: { rows?: number; className?: string }) {
  return (
    <ul role="status" aria-busy="true" className={cn('m-0 list-none p-0', className)}>
      {Array.from({ length: rows }, (_, i) => (
        <li key={i} aria-hidden className="border-b border-row-line last:border-0">
          <div className="flex w-full items-center justify-between gap-2 py-1.5">
            <span className="flex flex-col">
              <SkeletonLine lineClassName="w-28" />
              <span className="flex h-4 items-center">
                <Skeleton className="h-2.5 w-20" />
              </span>
            </span>
            <SkeletonPill className="w-16" />
          </div>
        </li>
      ))}
    </ul>
  );
}

export function FormSkeleton({ fields = 4, className }: { fields?: number; className?: string }) {
  return (
    <div role="status" aria-busy="true" className={cn('flex flex-col gap-2', className)}>
      {Array.from({ length: fields }, (_, i) => (
        <div key={i} aria-hidden className="flex flex-col gap-0.75">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
      ))}
    </div>
  );
}

export function SheetBodySkeleton({ meta = false, sections = 3, rows = 4, columns = 1, className }: { meta?: boolean; sections?: number; rows?: number; columns?: 1 | 2; className?: string }) {
  const blocks = Array.from({ length: sections }, (_, i) => <SectionSkeleton key={i} rows={rows} />);
  return (
    <div role="status" aria-busy="true" className={cn('flex flex-col gap-1.5', className)}>
      {meta ? <MetaCardSkeleton /> : null}
      {columns === 2 ? (
        <div className="grid gap-2 md:grid-cols-2">
          <div className="flex flex-col gap-2">{blocks.slice(0, Math.ceil(blocks.length / 2))}</div>
          <div className="flex flex-col gap-2">{blocks.slice(Math.ceil(blocks.length / 2))}</div>
        </div>
      ) : (
        blocks
      )}
    </div>
  );
}

export function SheetDescSkeleton() {
  return (
    <span aria-hidden className="flex h-[21px] items-center">
      <Skeleton className="h-3 w-28" />
    </span>
  );
}

export function SheetBadgeSkeleton() {
  return <SkeletonPill className="h-[26px] w-20" />;
}

const SECTION_CARD = 'flex min-w-0 flex-col gap-[9px] rounded-[20px] border border-border bg-card p-[11px]';

export function DetailSectionSkeleton({ paragraph = true, rows = 5 }: { paragraph?: boolean; rows?: number }) {
  return (
    <div aria-hidden className={SECTION_CARD}>
      {paragraph ? (
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-3/4" />
        </div>
      ) : null}
      <div className="flex flex-col">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-[33px] items-center justify-between gap-1.5 last:h-8">
            <Skeleton className="h-2.5 w-14" />
            <Skeleton className="h-3 w-24" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function StatGridSkeleton({ cells = 4, className }: { cells?: number; className?: string }) {
  return (
    <div aria-hidden className={cn('grid grid-cols-2 gap-1 sm:grid-cols-4', className)}>
      {Array.from({ length: cells }, (_, i) => (
        <Skeleton key={i} className="h-[50.5px] rounded-xl" />
      ))}
    </div>
  );
}

export function ListSectionSkeleton({ rows = 1 }: { rows?: number }) {
  return (
    <div aria-hidden className={SECTION_CARD}>
      <div className="flex h-[25.5px] items-center">
        <Skeleton className="h-3.5 w-28" />
      </div>
      <div className="flex flex-col gap-1">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-6 items-center justify-between gap-1.5">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-32" />
          </div>
        ))}
      </div>
    </div>
  );
}
