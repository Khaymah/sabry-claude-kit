import type { PointerEvent } from 'react';
import { usePhone } from '@/hooks/usePhone';
import { cn } from '@/lib/utils';

export interface TruncateProps {
  children: string;
  words?: number;
  className?: string;
}

const mark = (event: PointerEvent<HTMLElement>, text: string, cut: boolean) => {
  const el = event.currentTarget;
  if (cut || el.scrollWidth > el.clientWidth + 1) el.dataset.tip = text;
  else delete el.dataset.tip;
};

export function Truncate({ children, words, className }: TruncateProps) {
  const parts = children.trim().split(/\s+/);
  const phone = usePhone();
  const cut = !phone && words !== undefined && parts.length > words;
  return (
    <span data-truncate onPointerEnter={(event) => mark(event, children, cut)} className={cn('block max-w-[190px] truncate', className)}>
      {cut ? (
        <>
          <span aria-hidden>{parts.slice(0, words).join(' ')}…</span>
          <span className="sr-only">{children}</span>
        </>
      ) : children}
    </span>
  );
}
