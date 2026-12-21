import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface StatCardProps {
  label: string;
  value: ReactNode;
  delta?: ReactNode;
  deltaTone?: 'up' | 'down' | 'neutral';
  compact?: boolean;
  tone?: 'danger' | 'warning' | 'success';
  className?: string;
}

const TONES = {
  up: 'bg-success/12 text-success-text',
  down: 'bg-destructive/12 text-danger-text',
  neutral: 'bg-muted text-muted-foreground',
} as const;

const VALUE_TONES = { danger: 'text-danger-text', warning: 'text-warning-text', success: 'text-success-text' } as const;

export function StatCard({ label, value, delta, deltaTone = 'neutral', compact = false, tone, className }: StatCardProps) {
  return (
    <div
      className={cn(
        'flex flex-col border border-border bg-card text-start',
        compact ? 'gap-1 rounded-[18px] px-2.5 py-[9px]' : 'gap-0.75 rounded-2xl p-1.75 md:gap-1.5 md:rounded-[20px] md:p-2.5',
        className,
      )}
    >
      <span className="text-xs text-muted-foreground md:text-[13px]">{label}</span>
      <span className={cn('font-semibold tracking-[-0.5px]', tone ? VALUE_TONES[tone] : 'text-strong', compact ? 'text-[20px] leading-tight' : 'text-[22px] md:text-[30px]')}>{value}</span>
      {delta ? (
        <span className={cn('inline-flex w-fit rounded-full px-1.25 py-[1.5px] text-xs font-medium', TONES[deltaTone])}>{delta}</span>
      ) : null}
    </div>
  );
}
