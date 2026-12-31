import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Skeleton } from '@/components/skeleton';
import { cn } from '@/lib/utils';

export interface KpiTileProps {
  label: string;
  value: ReactNode;
  change?: { text: string; dir: 'up' | 'down' | 'flat'; good?: boolean };
  hint?: string;
  tone?: 'danger' | 'warning';
  to?: string;
  loading?: boolean;
}

const VALUE_TONE = { danger: 'text-danger-text', warning: 'text-warning-text' } as const;

export function KpiTile({ label, value, change, hint, tone, to, loading = false }: KpiTileProps) {
  const changeTone = !change || change.dir === 'flat' ? 'text-muted-foreground' : (change.good ?? change.dir === 'up') ? 'text-success-text' : 'text-danger-text';
  const body = (
    <>
      <span className="text-xs text-muted-foreground max-md:line-clamp-2 max-md:leading-4 md:truncate">{label}</span>
      <span className="contents max-md:flex max-md:min-w-0 max-md:flex-wrap max-md:items-baseline max-md:justify-between max-md:gap-x-1.5">
      <span className={cn('text-[20px] max-md:shrink-0 max-md:whitespace-nowrap max-md:text-[17px] font-semibold leading-tight tracking-[-0.3px] tabular-nums', tone ? VALUE_TONE[tone] : 'text-strong')}>
        {loading ? <span className="flex h-[1.25em] items-center"><Skeleton className="h-4 w-14" /></span> : value}
      </span>
      {change !== undefined || hint !== undefined ? (
        <span className="flex min-h-4 min-w-0 items-center gap-1 text-[11px]">
          {change ? <span className={cn('font-medium', changeTone, loading && 'invisible')}>{change.text}</span> : null}
          {hint ? <span className="text-muted-foreground max-md:line-clamp-2 md:truncate">{hint}</span> : null}
        </span>
      ) : null}
      </span>
    </>
  );
  const className = 'flex min-w-0 flex-col gap-0.5 rounded-xl border border-border bg-card px-2.5 py-1.5 text-start';
  return to ? (
    <Link to={to} className={cn(className, 'transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-ring')}>
      {body}
    </Link>
  ) : (
    <div className={className}>{body}</div>
  );
}
