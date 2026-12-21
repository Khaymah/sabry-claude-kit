import type { ReactNode } from 'react';
import Inbox from 'lucide-react/dist/esm/icons/inbox.mjs';
import { cn } from '@/lib/utils';

export interface EmptyStateProps {
  title: string;
  description?: string;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ title, description, icon, action, className }: EmptyStateProps) {
  return (
    <div className={cn('flex flex-col items-center gap-1.5 px-3 py-5 text-center', className)}>
      <span className="flex size-12 items-center justify-center rounded-2xl bg-muted text-primary-text">
        {icon ?? <Inbox className="size-5" aria-hidden />}
      </span>
      <p className="m-0 text-sm font-medium text-strong">{title}</p>
      {description ? <p className="m-0 max-w-sm text-[13px] text-muted-foreground">{description}</p> : null}
      {action}
    </div>
  );
}
