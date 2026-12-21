import { FilterChip } from '@/components/page';
import { formatCompact } from '@/lib/formatCompact';
import { Skeleton } from '@/components/skeleton';
import { cn } from '@/lib/utils';

export interface StatusChip<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export interface StatusChipsProps<T extends string> {
  chips: Array<StatusChip<T>>;
  value: T;
  onChange: (next: T) => void;
  label: string;
  className?: string;
  loading?: boolean;
}

export function StatusChips<T extends string>({ chips, value, onChange, label, className, loading = false }: StatusChipsProps<T>) {
  return (
    <div role="group" aria-label={label} className={cn('flex flex-wrap items-center gap-1', className)}>
      {chips.map((chip) => (
        <FilterChip key={chip.value} active={chip.value === value} onClick={() => onChange(chip.value)}>
          {chip.label}
          {chip.count !== undefined ? (
            <span className="inline-block min-w-[4ch] text-center tabular-nums opacity-80">{formatCompact(chip.count)}</span>
          ) : loading ? (
            <span className="flex h-4 min-w-[4ch] items-center justify-center text-xs">
              <Skeleton className="h-2.5 w-[3.5ch]" />
            </span>
          ) : null}
        </FilterChip>
      ))}
    </div>
  );
}
