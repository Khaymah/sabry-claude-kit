import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('flex flex-wrap items-center gap-1.5', className)}>{children}</div>;
}

export const TOOLBAR_SEARCH = 'min-w-[200px] max-w-[320px] flex-[1_1_220px]';
export const TOOLBAR_SEARCH_INPUT = 'h-9 md:h-9';
export const TABLE_WRAPPER = 'w-full overflow-auto';
export const ROW_ACTION =
  'inline-flex h-7 items-center gap-1 rounded-lg border border-primary-text/40 bg-primary-text/10 px-2.5 text-xs font-medium text-primary-text transition-colors hover:bg-primary-text/20 disabled:opacity-50';
