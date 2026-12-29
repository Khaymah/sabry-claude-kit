import { useEffect, useRef } from 'react';
import { Skeleton } from '@/components/skeleton';
import { useEdgeScroll } from '@/hooks/useEdgeScroll';
import { EdgeArrows } from './EdgeArrows';
import { cn } from '@/lib/utils';

export interface PageTab<T extends string> {
  id: T;
  label: string;
  count?: number | string;
  tone?: 'default' | 'danger';
  countLoading?: boolean;
}

export interface PageTabsProps<T extends string> {
  tabs: Array<PageTab<T>>;
  active: T;
  onSelect: (id: T) => void;
  label?: string;
  scroll?: boolean;
}

export function PageTabs<T extends string>({ tabs, active, onSelect, label, scroll = true }: PageTabsProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const { edges, nudge } = useEdgeScroll(listRef, scroll, tabs.length);
  useEffect(() => {
    if (!scroll) return;
    listRef.current?.querySelector<HTMLElement>('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [scroll, active]);
  const list = (
    <div ref={listRef} role="tablist" aria-label={label} className={cn('flex gap-1 border-b border-border', scroll ? 'flex-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden' : 'flex-wrap')}>
      {tabs.map((item) => {
        const selected = active === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`tab-${item.id}`}
            aria-selected={selected}
            onClick={() => onSelect(item.id)}
            className={cn(
              '-mb-px inline-flex min-h-9 items-center gap-2 border-b-2 px-4 text-sm max-md:px-3 transition-colors',
              scroll && 'shrink-0 whitespace-nowrap',
              selected ? 'border-primary-text font-semibold text-strong' : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            <span className="grid text-center">
              <span className="[grid-area:1/1]">{item.label}</span>
              <span aria-hidden className="invisible h-0 overflow-hidden font-semibold [grid-area:1/1]">{item.label}</span>
            </span>
            {item.count === undefined && item.countLoading ? (
              <span className="inline-flex min-w-[3.5ch] justify-center rounded-full bg-muted px-1 py-px text-xs">
                <Skeleton className="my-[5px] h-2.5 w-[2.5ch]" />
              </span>
            ) : null}
            {item.count !== undefined ? (
              <span
                className={cn(
                  'inline-block min-w-[3.5ch] text-center rounded-full px-1 py-px text-xs tabular-nums',
                  item.tone === 'danger'
                    ? 'bg-destructive/16 text-danger-text'
                    : selected
                      ? 'bg-accent text-primary-text'
                      : 'bg-muted text-muted-foreground',
                )}
              >
                {item.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
  if (!scroll) return list;
  return (
    <div className="relative">
      {list}
      <span className="max-md:hidden"><EdgeArrows edges={edges} nudge={nudge} inset="h-[calc(100%-1px)]" /></span>
    </div>
  );
}
