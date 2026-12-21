import { cn } from '@/lib/utils';
import { KpiSkeleton } from './CardSkeleton';
import { ChartCardSkeleton } from './ChartSkeleton';
import { FormSkeleton } from './SheetSkeleton';
import { Skeleton } from './Skeleton';
import { TableBodySkeleton, type SkeletonColumn } from './TableSkeleton';

export type PageSkeletonBody = 'table' | 'home' | 'form' | 'cards' | 'blocks';

export interface PageSkeletonProps {
  tabs?: number;
  toolbar?: boolean;
  body?: PageSkeletonBody;
  columns?: number;
  rows?: number;
  blocks?: number[];
  className?: string;
}

export function BlockSkeleton({ height, className }: { height: number; className?: string }) {
  return (
    <div role="status" aria-busy="true" className={cn('flex flex-col gap-1.5 overflow-hidden rounded-2xl border border-border bg-card p-2.5', className)} style={{ height }}>
      <Skeleton className="h-4 w-32" />
      <Skeleton className="h-3.5 w-full" />
      <Skeleton className="h-3.5 w-2/3" />
    </div>
  );
}

function TabsSkeleton({ count }: { count: number }) {
  return (
    <div aria-hidden className="flex flex-wrap gap-1 border-b border-border">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="-mb-px flex min-h-9 items-center border-b-2 border-transparent px-4">
          <Skeleton className="h-3.5 w-20" />
        </div>
      ))}
    </div>
  );
}

function ToolbarSkeleton() {
  return (
    <div aria-hidden className="flex flex-wrap items-center gap-1.25">
      {[20, 16, 24, 14].map((w, i) => (
        <Skeleton key={i} className="h-8 rounded-full" style={{ width: `${w * 4.5}px` }} />
      ))}
      <Skeleton className="h-8 w-48 rounded-[10px]" />
      <span className="ms-auto" />
      <Skeleton className="h-8 w-[72px] rounded-[10px]" />
      <Skeleton className="h-8 w-8 rounded-[10px]" />
    </div>
  );
}

function TableAreaSkeleton({ columns, rows }: { columns: number; rows: number }) {
  const cols: SkeletonColumn[] = Array.from({ length: columns }, (_, i) => ({ id: String(i) }));
  return (
    <div className="table-region">
      <div className="data-table-container w-full">
        <div data-table-wrapper className="w-full overflow-hidden">
          <table className="w-full min-w-[720px] border-collapse text-start text-sm md:min-w-full">
            <thead>
              <tr className="bg-muted text-muted-foreground">
                {cols.map((c) => (
                  <th key={c.id} className="bg-muted px-2.5 py-1.5 text-start">
                    <div className="flex h-4 items-center">
                      <Skeleton className="h-2.5 w-14" />
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <TableBodySkeleton columns={cols} rows={rows} />
            </tbody>
          </table>
        </div>
      </div>
      <div className="table-footer flex items-center justify-between gap-1.5 px-2.5 py-1.75">
        <Skeleton className="h-3 w-28" />
        <div className="flex gap-0.75">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="size-8 rounded-lg" />
          ))}
        </div>
      </div>
    </div>
  );
}

export function PageSkeleton({ tabs = 0, toolbar = true, body = 'table', columns = 6, rows = 14, blocks = [], className }: PageSkeletonProps) {
  return (
    <div role="status" aria-busy="true" className={cn('flex min-w-0 flex-col gap-2.5', className)}>
      {tabs > 0 ? <TabsSkeleton count={tabs} /> : null}
      {toolbar && body !== 'form' ? <ToolbarSkeleton /> : null}
      {body === 'table' ? <TableAreaSkeleton columns={columns} rows={rows} /> : null}
      {body === 'home' ? (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-1 gap-2 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          {[4, 6].map((count) => (
            <div key={count} aria-hidden className="flex flex-col gap-[9px] rounded-[20px] border border-border bg-card p-[11px]">
              <Skeleton className="h-4 w-32" />
              <div className={cn('grid gap-1.5', count === 4 ? 'grid-cols-2 md:grid-cols-4 xl:grid-cols-2' : 'grid-cols-2 sm:grid-cols-3')}>
                {Array.from({ length: count }, (_, i) => (
                  <div key={i} className="flex h-[58px] flex-col justify-center gap-1 rounded-xl border border-border px-2.5">
                    <Skeleton className="h-3 w-20" />
                    <Skeleton className="h-4 w-14" />
                  </div>
                ))}
              </div>
            </div>
          ))}
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3 md:[&>*:last-child]:col-span-2 xl:[&>*:last-child]:col-span-1">
            {Array.from({ length: 3 }, (_, i) => (
              <ChartCardSkeleton key={i} />
            ))}
          </div>
        </div>
      ) : null}
      {body === 'blocks' ? (
        <div className="flex flex-col gap-2.5">
          {blocks.map((h, i) => (
            <BlockSkeleton key={i} height={h} />
          ))}
        </div>
      ) : null}
      {body === 'form' ? <FormSkeleton fields={5} className="max-w-3xl" /> : null}
      {body === 'cards' ? (
        <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }, (_, i) => (
            <KpiSkeleton key={i} className="h-28" />
          ))}
        </div>
      ) : null}
    </div>
  );
}
