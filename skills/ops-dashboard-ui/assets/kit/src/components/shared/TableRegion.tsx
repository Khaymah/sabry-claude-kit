import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function TableRegion({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('table-region', className)}>{children}</div>;
}
