import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface SectionCardProps {
  title?: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  as?: 'section' | 'div';
}

export function SectionCard({ title, aside, children, className, as: Tag = 'section' }: SectionCardProps) {
  return (
    <Tag className={cn('flex min-w-0 flex-col gap-[9px] rounded-[20px] border border-border bg-card p-[11px] text-start', className)}>
      {title || aside ? (
        <div className="flex items-center justify-between gap-x-1.5 max-md:has-[.max-md\:w-full]:flex-wrap">
          {title ? <h2 className="m-0 text-[17px] font-semibold text-strong max-md:text-base">{title}</h2> : <span />}
          {aside}
        </div>
      ) : null}
      {children}
    </Tag>
  );
}
