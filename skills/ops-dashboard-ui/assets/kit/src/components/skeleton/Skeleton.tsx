import type { CSSProperties, ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  return <div aria-hidden className={cn('skeleton', className)} style={style} />;
}

export function SkeletonLine({ className, lineClassName }: { className?: string; lineClassName?: string }) {
  return (
    <div aria-hidden className={cn('flex h-5 items-center', className)}>
      <Skeleton className={cn('h-3 w-20', lineClassName)} />
    </div>
  );
}

export function SkeletonPill({ className }: { className?: string }) {
  return <Skeleton className={cn('h-5 w-14 rounded-full', className)} />;
}

export function SkeletonBlock({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <div role="status" aria-busy="true" className={className}>
      {children}
    </div>
  );
}

export function SkeletonStack({ className, secondaryClassName }: { className?: string; secondaryClassName?: string }) {
  return (
    <div aria-hidden className={cn('flex flex-col items-start gap-0.5', className)}>
      <SkeletonLine />
      <div className="flex h-4 items-center">
        <Skeleton className={cn('h-2.5 w-14', secondaryClassName)} />
      </div>
    </div>
  );
}
