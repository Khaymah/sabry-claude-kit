import { useId, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { originOf, type RevealOrigin } from '@/lib/themeReveal';

export interface Option { value: string; label: string; className?: string }

export function SettingGroup({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col pt-5 first:pt-1">
      {title ? <div className="flex min-h-8 items-center justify-between gap-2 pb-1"><h3 className="m-0 text-[15px] font-semibold text-strong">{title}</h3>{aside}</div> : null}
      {children}
    </section>
  );
}

export function SettingRow({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: ReactNode }) {
  const Tag = htmlFor ? 'label' : 'span';
  return (
    <div className="flex min-h-[60px] flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-row-line py-2.5 last:border-0">
      <Tag {...(htmlFor ? { htmlFor } : {})} className={cn('min-w-[130px] flex-1', htmlFor && 'cursor-pointer')}>
        <span className="block text-sm text-strong">{label}</span>
        {hint ? <span className="mt-0.5 block text-[13px] leading-relaxed text-muted-foreground">{hint}</span> : null}
      </Tag>
      {children}
    </div>
  );
}

export function Segmented({ label, options, value, onChange }: { label: string; options: Option[]; value: string; onChange: (value: string, origin: RevealOrigin) => void }) {
  const name = useId();
  return (
    <span role="radiogroup" aria-label={label} className="flex shrink-0 rounded-xl border border-input bg-muted p-0.5">
      {options.map((o) => (
        <label key={o.value} className={cn('relative flex h-9 cursor-pointer items-center rounded-[10px] px-3.5 text-[13px] transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring', value === o.value ? 'bg-accent font-medium text-primary-text' : 'text-muted-foreground hover:text-strong', o.className)}>
          <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={(event) => onChange(o.value, originOf(event))} className="absolute inset-0 cursor-pointer opacity-0" />
          {o.label}
        </label>
      ))}
    </span>
  );
}
