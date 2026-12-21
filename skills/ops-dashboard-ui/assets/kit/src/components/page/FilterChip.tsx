import type { ButtonHTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

export interface FilterChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  dashed?: boolean;
}

export function FilterChip({ active = false, dashed = false, className, type = 'button', ...rest }: FilterChipProps) {
  return (
    <button
      type={type}
      aria-pressed={dashed ? undefined : active}
      className={cn(
        'inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3.5 text-[13px] transition-colors',
        dashed
          ? 'border-dashed border-input text-muted-foreground hover:text-foreground'
          : active
            ? 'border-primary-text bg-primary-text/12 text-primary-text'
            : 'border-input text-foreground/80 hover:bg-accent',
        className,
      )}
      {...rest}
    />
  );
}
