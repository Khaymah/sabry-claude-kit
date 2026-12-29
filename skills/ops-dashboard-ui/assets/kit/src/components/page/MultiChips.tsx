import { cn } from '@/lib/utils';

export function MultiChips({ label, options, value, onChange }: { label: string; options: Array<{ value: string; label: string }>; value: string[]; onChange: (next: string[]) => void }) {
  return (
    <div className="flex flex-col gap-1 text-start">
      <span className="text-[13px] font-medium text-muted-foreground">{label}</span>
      <div role="group" aria-label={label} className="flex flex-wrap gap-1" data-wrap>
        {options.map((o) => {
          const on = value.includes(o.value);
          return (
            <button
              key={o.value}
              type="button"
              aria-pressed={on}
              onClick={() => onChange(on ? value.filter((x) => x !== o.value) : options.map((x) => x.value).filter((x) => x === o.value || value.includes(x)))}
              className={cn('min-h-9 rounded-xl border px-3 text-sm transition-colors', on ? 'border-primary-text bg-primary-text/13 font-semibold text-primary-text' : 'border-input text-foreground/80 hover:bg-accent')}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
