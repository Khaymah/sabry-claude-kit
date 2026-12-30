import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function Field({ label, hint, alert, children, className }: { label: string; hint?: string; alert?: boolean; children: ReactNode; className?: string }) {
  return (
    <label className={cn('flex flex-col gap-0.75 text-start', className)}>
      <span className="text-[13px] font-medium text-muted-foreground">{label}</span>
      {children}
      {hint ? <span role={alert ? 'alert' : undefined} className="text-xs text-muted-foreground/80">{hint}</span> : null}
    </label>
  );
}

export function ChoiceChips<T extends string | number>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: Array<{ value: T; label: string; reason?: string }>;
  value: T | '';
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1 text-start">
      <span className="text-[13px] font-medium text-muted-foreground">{label}</span>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1">
        {options.map((option) => {
          const on = option.value === value;
          return (
            <button
              key={String(option.value)}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled || option.reason != null}
              title={option.reason}
              onClick={() => onChange(option.value)}
              className={cn(
                'min-h-11 rounded-xl border px-[18px] max-md:min-h-10 max-md:px-3.5 text-sm transition-colors disabled:opacity-60',
                on ? 'border-primary-text bg-primary-text/13 font-semibold text-primary-text' : 'border-input text-foreground/80 hover:bg-accent',
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {options.some((option) => option.reason) ? <span className="text-xs text-muted-foreground">{options.find((option) => option.reason)?.reason}</span> : null}
    </div>
  );
}
