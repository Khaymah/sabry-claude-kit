import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface PageHeaderProps {
  breadcrumb?: string[];
  title: string;
  description?: string;
  actionsRef?: (node: HTMLDivElement | null) => void;
  trailing?: ReactNode;
  className?: string;
}

export function PageHeader({ breadcrumb, title, description, actionsRef, trailing, className }: PageHeaderProps) {
  return (
    <header className={cn('flex flex-wrap items-end gap-2', className)}>
      <div className="flex min-w-[260px] flex-1 flex-col gap-1 text-start">
        {breadcrumb && breadcrumb.length > 0 ? (
          <nav aria-label="breadcrumb" className="hidden text-[13px] text-muted-foreground md:block">
            {breadcrumb.map((part, index) => (
              <span key={`${index}-${part}`}>
                {index > 0 ? <span aria-hidden> / </span> : null}
                {part}
              </span>
            ))}
          </nav>
        ) : null}
        <h1 className="m-0 max-md:sr-only text-[26px] font-semibold leading-tight text-strong">{title}</h1>
        {description ? <p title={description} className="m-0 truncate text-sm text-muted-foreground">{description}</p> : null}
      </div>
      <div ref={actionsRef} className="flex flex-wrap items-center gap-1.5 empty:hidden" />
      {trailing}
    </header>
  );
}
