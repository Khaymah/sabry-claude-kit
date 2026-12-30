import type { ReactNode } from 'react';

export interface TimelineItem {
  key: string;
  label: string;
  at?: ReactNode;
  note?: ReactNode;
}

export function Timeline({ items }: { items: TimelineItem[] }) {
  return (
    <ol className="m-0 flex list-none flex-col p-0">
      {items.map((item, index) => (
        <li key={item.key} className="relative flex gap-2 pb-2.5 last:pb-0">
          {index < items.length - 1 ? <span aria-hidden className="absolute start-[4px] top-3 h-[calc(100%-6px)] w-px bg-border" /> : null}
          <span aria-hidden className="mt-1.5 size-[9px] shrink-0 rounded-full bg-primary-text" />
          <div className="min-w-0 text-start">
            <p className="m-0 text-sm font-medium text-strong">{item.label}</p>
            {item.at ? <p className="m-0 text-xs text-muted-foreground"><bdi>{item.at}</bdi></p> : null}
            {item.note ? <p className="m-0 mt-0.5 text-[13px] text-muted-foreground">{item.note}</p> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
