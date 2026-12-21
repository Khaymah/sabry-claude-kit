import type { ReactNode } from 'react';
import { Skeleton } from '@/components/skeleton';

export function FoundCount({ children }: { children?: ReactNode }) {
  return (
    <span className="flex h-8 w-32 shrink-0 items-center text-[13px] text-muted-foreground">
      {children ? <bdi>{children}</bdi> : <Skeleton className="h-3 w-24" />}
    </span>
  );
}
