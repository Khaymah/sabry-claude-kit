import Check from 'lucide-react/dist/esm/icons/check.mjs';
import { cn } from '@/lib/utils';

export function StepRail({ steps, at, onGo, label }: { steps: string[]; at: number; onGo: (step: number) => void; label: string }) {
  return (
    <ol className="m-0 flex list-none items-center gap-1 p-0" aria-label={label}>
      {steps.map((text, i) => (
        <li key={text} className={cn('flex flex-1 items-center gap-1 last:flex-none', i === at ? 'shrink-0' : 'min-w-0')}>
          <button type="button" disabled={i >= at} aria-current={i === at ? 'step' : undefined} onClick={() => onGo(i)} className="flex min-w-0 items-center gap-1.5 rounded-lg py-1 text-[13px] disabled:cursor-default">
            <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold', i < at ? 'border-transparent bg-success-soft text-success-text' : i === at ? 'border-primary-text bg-primary-text/13 text-primary-text' : 'border-input text-muted-foreground')}>{i < at ? <Check className="size-3.5" aria-hidden /> : i + 1}</span>
            <span className={cn('truncate', i === at ? 'font-semibold text-strong' : 'text-muted-foreground max-md:sr-only')}>{text}</span>
          </button>
          {i < steps.length - 1 ? <span aria-hidden className="h-px min-w-2 flex-1 bg-input" /> : null}
        </li>
      ))}
    </ol>
  );
}

export function StepDots({ labels, at }: { labels: string[]; at: number }) {
  return (
    <ol className="m-0 flex list-none flex-wrap items-center gap-x-1.5 gap-y-1 p-0 text-xs">
      {labels.map((label, i) => (
        <li key={label} className="flex items-center gap-1.5">
          {i > 0 ? <span aria-hidden className="h-px w-4 bg-input" /> : null}
          <span aria-hidden className={cn('size-2.5 rounded-full', i < at ? 'bg-success' : i === at ? 'bg-warning' : 'bg-input')} />
          <span className={i === at ? 'font-medium text-strong' : 'text-muted-foreground'}>{label}</span>
        </li>
      ))}
    </ol>
  );
}
