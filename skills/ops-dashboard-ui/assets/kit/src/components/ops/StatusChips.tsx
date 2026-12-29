import { FilterChip } from '@/components/page';
import { formatCompact } from '@/lib/formatCompact';
import { Skeleton } from '@/components/skeleton';
import { ScrollRow } from '@/components/shared/ScrollRow';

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
  sub?: { chips: Array<StatusChip<string>>; value: string; onChange: (next: string) => void; label: string } | null;
}

function Chips<T extends string>({ chips, value, onChange, label, loading }: Omit<StatusChipsProps<T>, 'className' | 'sub'>) {
  return (
    <div role="group" aria-label={label} className="flex flex-nowrap items-center gap-1">
      {chips.map((chip) => (
        <FilterChip key={chip.value} className="shrink-0 whitespace-nowrap px-2.5" active={chip.value === value} onClick={() => onChange(chip.value)}>
          {chip.label}
          {chip.count !== undefined ? (
            <span className="inline-block min-w-[2ch] text-center tabular-nums opacity-80">{formatCompact(chip.count)}</span>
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

export function StatusChips<T extends string>({ className, sub, ...main }: StatusChipsProps<T>) {
  return (
    <ScrollRow className={className} watch={main.chips.length + (sub?.chips.length ?? 0)}>
      {sub ? (
        <div className="flex flex-nowrap items-center gap-2">
          <Chips {...main} />
          <span aria-hidden className="h-5 w-px shrink-0 bg-input" />
          <div key={main.value} className="tab-enter"><Chips {...sub} /></div>
        </div>
      ) : <Chips {...main} />}
    </ScrollRow>
  );
}
