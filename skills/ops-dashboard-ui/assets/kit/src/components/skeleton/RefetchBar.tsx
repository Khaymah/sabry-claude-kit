import { cn } from '@/lib/utils';

export function RefetchBar({ active, className }: { active: boolean; className?: string }) {
  if (!active) return null;
  return <div role="progressbar" aria-busy="true" aria-label="loading" className={cn('refetch-bar', className)} />;
}
