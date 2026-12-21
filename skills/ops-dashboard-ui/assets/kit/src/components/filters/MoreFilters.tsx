import type { ReactNode } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useTranslation } from 'react-i18next';
import SlidersHorizontal from 'lucide-react/dist/esm/icons/sliders-horizontal.mjs';
import { cn } from '@/lib/utils';

export interface MoreFiltersProps {
  children: ReactNode;
  activeCount?: number;
  width?: number;
}

export function MoreFilters({ children, activeCount = 0, width = 280 }: MoreFiltersProps) {
  const { t } = useTranslation();
  return (
    <Popover.Root>
      <Popover.Trigger
        type="button"
        className={cn(
          'inline-flex min-h-8 items-center gap-1 rounded-full border px-3 text-[13px] transition-colors',
          activeCount > 0 ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-dashed border-input text-muted-foreground hover:text-foreground',
        )}
      >
        <SlidersHorizontal className="size-3.5" aria-hidden />
        {t('filters.more')}
        {activeCount > 0 ? <bdi className="text-xs tabular-nums">{activeCount}</bdi> : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-[200]" sideOffset={6} align="start">
          <Popover.Popup
            style={{ width }}
            className="flex max-w-[calc(100vw-1rem)] flex-col gap-1.5 rounded-xl border border-input bg-popover p-2 text-start shadow-xl outline-none"
          >
            {children}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
