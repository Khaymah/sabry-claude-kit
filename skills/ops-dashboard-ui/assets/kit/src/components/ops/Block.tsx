import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function Block({ title, aside, children, className }: { title?: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('flex min-w-0 flex-col gap-2 rounded-xl border border-border p-2.5', className)}>
      {title || aside ? <div className="flex items-center justify-between gap-2"><h3 className="m-0 text-[15px] font-semibold text-strong">{title}</h3>{aside}</div> : null}
      {children}
    </section>
  );
}
