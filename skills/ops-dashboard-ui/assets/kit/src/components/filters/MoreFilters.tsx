import { useContext, useId, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useTranslation } from 'react-i18next';
import ListFilter from 'lucide-react/dist/esm/icons/list-filter.mjs';
import SlidersHorizontal from 'lucide-react/dist/esm/icons/sliders-horizontal.mjs';
import { Sheet } from '@/components/sheet';
import { Button } from '@/components/ui/button';
import { usePhone } from '@/hooks/usePhone';
import { cn } from '@/lib/utils';
import { FilterSlotContext } from './filterSlot';

const quiet = () => () => {};

export interface MoreFiltersProps {
  children?: ReactNode;
  activeCount?: number;
  width?: number;
  label?: string;
}

export function MoreFilters({ children, activeCount = 0, width = 280, label }: MoreFiltersProps) {
  const { t } = useTranslation();
  const phone = usePhone();
  const [open, setShown] = useState(false);
  const context = useContext(FilterSlotContext);
  const id = useId();
  const claim = context?.claimButton;
  useLayoutEffect(() => claim?.(id), [claim, id]);
  const slot = context && (!claim || context.buttonOwner === id) ? context : null;
  const waiting = useSyncExternalStore(slot?.subscribe ?? quiet, () => slot?.waiting() ?? '');
  const count = activeCount + (slot?.count ?? 0);
  const setOpen = (next: boolean) => {
    if (next) slot?.open();
    setShown(next);
  };
  const name = label ?? t('filters.more');
  const said = waiting ? t('smart.draftWaiting') : undefined;
  if (phone) {
    return (
      <>
        <button type="button" aria-haspopup="dialog" data-filter-trigger aria-label={said ? `${name}: ${said}` : name} onClick={() => setOpen(true)} className={cn('relative flex size-10 shrink-0 items-center justify-center rounded-[10px] border', count > 0 ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-input bg-muted text-muted-foreground')}>
          <ListFilter className="size-[18px]" aria-hidden />
          {waiting ? <span data-waiting className="absolute -start-1 -top-1 size-2 rounded-full bg-primary-text ring-2 ring-background" aria-hidden /> : null}
          {count > 0 ? <bdi className="absolute -end-1 -top-1 flex size-[18px] items-center justify-center rounded-full bg-primary text-[11px] font-semibold tabular-nums text-primary-foreground">{count}</bdi> : null}
        </button>
        <Sheet open={open} onClose={() => setOpen(false)} title={name} footer={slot && waiting ? <Button disabled={waiting === 'blocked'} onClick={() => { slot.apply(); setOpen(false); }}>{t('smart.apply')}</Button> : <Button onClick={() => setOpen(false)}>{t('filters.show')}</Button>}>
          <div className="flex flex-col gap-2 [&_select]:w-full">{children}{open ? slot?.section() : null}</div>
        </Sheet>
      </>
    );
  }
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        data-filter-trigger
        data-tip={said}
        className={cn(
          'inline-flex min-h-8 items-center gap-1 rounded-[10px] border px-2.5 text-[13px] transition-colors',
          count > 0 ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-dashed border-input text-muted-foreground hover:text-foreground',
        )}
      >
        <SlidersHorizontal className="size-3.5" aria-hidden />
        {name}
        {waiting ? <><span data-waiting className="size-2 rounded-full bg-primary-text" aria-hidden /><span className="sr-only">{said}</span></> : null}
        {count > 0 ? <bdi className="text-xs tabular-nums">{count}</bdi> : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-[200]" sideOffset={6} align="start">
          <Popover.Popup
            style={{ width }}
            className="popup flex max-h-[min(82dvh,600px)] max-w-[calc(100vw-1rem)] flex-col gap-1.5 overflow-y-auto rounded-xl border border-input bg-popover p-2 text-start shadow-xl outline-none [&>*]:shrink-0"
          >
            {children}
            {slot?.section(() => setOpen(false))}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
