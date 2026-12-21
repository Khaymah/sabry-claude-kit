import { FilterChip } from '@/components/page';
import { intlLocale } from '@/lib/intlLocale';
import { Skeleton } from '@/components/skeleton';
import { cn } from '@/lib/utils';

export interface ChipOption<T extends string = string> {
  value: T;
  label: string;
  count?: number | null;
}

export interface ChipGroupProps<T extends string = string> {
  value: T;
  options: ReadonlyArray<ChipOption<T>>;
  onChange: (next: T) => void;
  label: string;
  className?: string;
  loading?: boolean;
}

export function ChipGroup<T extends string = string>({ value, options, onChange, label, className, loading = false }: ChipGroupProps<T>) {
  const slot = options.some((option) => option.count != null);
  return (
    <div role="group" aria-label={label} className={cn('flex flex-wrap items-center gap-1', className)}>
      {options.map((option) => (
        <FilterChip key={option.value} active={value === option.value} onClick={() => onChange(option.value)} className="min-h-8 px-3 text-[13px]">
          {option.label}
          {option.count != null ? (
            <span className="inline-block min-w-[4ch] text-center text-xs tabular-nums opacity-70">
              <bdi>{new Intl.NumberFormat(intlLocale()).format(option.count)}</bdi>
            </span>
          ) : loading ? (
            <span className="flex h-4 min-w-[4ch] items-center justify-center text-xs">
              <Skeleton className="h-2.5 w-[3.5ch]" />
            </span>
          ) : slot ? (
            <span className="inline-block min-w-[4ch] text-center text-xs tabular-nums opacity-40">—</span>
          ) : null}
        </FilterChip>
      ))}
    </div>
  );
}
