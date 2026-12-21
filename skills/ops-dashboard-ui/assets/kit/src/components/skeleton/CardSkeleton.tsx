import { cn } from '@/lib/utils';
import { Skeleton } from './Skeleton';

export function CardSkeleton({ lines = 3, titleWidth = 'w-28', className }: { lines?: number; titleWidth?: string; className?: string }) {
  return (
    <div role="status" aria-busy="true" className={cn('dashboard-card flex flex-col gap-1.5 rounded-[20px] p-2.5', className)}>
      <Skeleton className={cn('h-4', titleWidth)} />
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={cn('h-3.5', i === lines - 1 ? 'w-2/3' : 'w-full')} />
      ))}
    </div>
  );
}

export function KpiSkeleton({ className }: { className?: string }) {
  return (
    <div role="status" aria-busy="true" className={cn('dashboard-card flex flex-col gap-1 rounded-[20px] p-2.5', className)}>
      <Skeleton className="h-3.5 w-20" />
      <Skeleton className="h-7 w-24" />
      <Skeleton className="h-3 w-16" />
    </div>
  );
}
