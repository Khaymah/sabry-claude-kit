import { useState, type ReactNode } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useTranslation } from 'react-i18next';
import ListFilter from 'lucide-react/dist/esm/icons/list-filter.mjs';
import SlidersHorizontal from 'lucide-react/dist/esm/icons/sliders-horizontal.mjs';
import { Sheet } from '@/components/sheet';
import { Button } from '@/components/ui/button';
import { usePhone } from '@/hooks/usePhone';
import { cn } from '@/lib/utils';

export interface MoreFiltersProps {
  children: ReactNode;
  activeCount?: number;
  width?: number;
  label?: string;
}

export function MoreFilters({ children, activeCount = 0, width = 280, label }: MoreFiltersProps) {
  const { t } = useTranslation();
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  if (phone) {
    return (
      <>
        <button type="button" aria-haspopup="dialog" aria-label={label ?? t('filters.more')} onClick={() => setOpen(true)} className={cn('relative flex size-10 shrink-0 items-center justify-center rounded-[10px] border', activeCount > 0 ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-input bg-muted text-muted-foreground')}>
          <ListFilter className="size-[18px]" aria-hidden />
          {activeCount > 0 ? <bdi className="absolute -end-1 -top-1 flex size-[18px] items-center justify-center rounded-full bg-primary text-[11px] font-semibold tabular-nums text-primary-foreground">{activeCount}</bdi> : null}
        </button>
        <Sheet open={open} onClose={() => setOpen(false)} title={label ?? t('filters.more')} footer={<Button onClick={() => setOpen(false)}>{t('filters.show')}</Button>}><div className="flex flex-col gap-2 [&_select]:w-full">{children}</div></Sheet>
      </>
    );
  }
  return (
    <Popover.Root>
      <Popover.Trigger
        type="button"
        className={cn(
          'inline-flex min-h-8 items-center gap-1 rounded-[10px] border px-2.5 text-[13px] transition-colors',
          activeCount > 0 ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-dashed border-input text-muted-foreground hover:text-foreground',
        )}
      >
        <SlidersHorizontal className="size-3.5" aria-hidden />
        {label ?? t('filters.more')}
        {activeCount > 0 ? <bdi className="text-xs tabular-nums">{activeCount}</bdi> : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-[200]" sideOffset={6} align="start">
          <Popover.Popup
            style={{ width }}
            className="popup flex max-w-[calc(100vw-1rem)] flex-col gap-1.5 rounded-xl border border-input bg-popover p-2 text-start shadow-xl outline-none"
          >
            {children}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
