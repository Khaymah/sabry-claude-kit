import { cn } from '@/lib/utils';
import { Skeleton } from './Skeleton';

export function ChartSkeleton({ height = 190, className }: { height?: number; className?: string }) {
  return <Skeleton className={cn('w-full rounded-xl', className)} style={{ height }} />;
}

export function ChartCardSkeleton({ height = 190, className }: { height?: number; className?: string }) {
  return (
    <div aria-hidden className={cn('flex min-w-0 flex-col gap-1 rounded-[20px] border border-border bg-card p-1.5 text-start', className)}>
      <div className="flex h-5 items-center">
        <Skeleton className="h-3.5 w-28" />
      </div>
      <ChartSkeleton height={height} />
    </div>
  );
}
