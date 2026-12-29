import { Skeleton } from '@/components/skeleton';
import { metricCols } from '@/components/page/metric-cols';
import { cn } from '@/lib/utils';

export interface KpiItem {
  label: string;
  value: string | undefined;
  tone?: 'default' | 'warning' | 'danger';
}

const TONE = {
  default: 'text-strong',
  warning: 'text-warning-text',
  danger: 'text-danger-text',
} as const;

export function KpiStrip({ items, label, loading = false }: { items: KpiItem[]; label: string; loading?: boolean }) {
  if (!items.length) return null;
  return (
    <section aria-label={label} className={cn('metric-strip grid gap-1.5 sm:flex sm:flex-wrap', metricCols(items.length))}>
      {items.map((item) => (
        <div key={item.label} className="flex min-w-0 flex-col gap-0.5 rounded-xl border border-border bg-card px-2.5 py-1.5 text-start sm:min-w-[136px]">
          <span className="text-xs text-muted-foreground max-md:whitespace-nowrap md:truncate">{item.label}</span>
          <span className={cn('text-[19px] font-semibold leading-tight tabular-nums', TONE[item.tone ?? 'default'])}>
            {loading ? <span className="flex h-[23.75px] items-center"><Skeleton className="h-4 w-12" /></span> : (item.value ?? '—')}
          </span>
        </div>
      ))}
    </section>
  );
}
