import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface FilterBarProps {
  children: ReactNode;
  className?: string;
  label?: string;
}

export function FilterBar({ children, className, label }: FilterBarProps) {
  return (
    <div role="group" aria-label={label} className={cn('flex flex-wrap items-center gap-1.25', className)}>
      {children}
    </div>
  );
}

export function FilterBarSpacer() {
  return <span className="ms-auto" aria-hidden />;
}
