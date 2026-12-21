import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { metricCols } from './metric-cols';

export interface MetricGridProps {
  count: number;
  kind?: 'tile' | 'card';
  label?: string;
  className?: string;
  children: ReactNode;
}

export function MetricGrid({ count, kind = 'tile', label, className, children }: MetricGridProps) {
  return (
    <div role={label ? 'group' : undefined} aria-label={label} className={cn('grid', kind === 'tile' ? 'gap-1.5' : 'gap-2', metricCols(count, kind), className)}>
      {children}
    </div>
  );
}
