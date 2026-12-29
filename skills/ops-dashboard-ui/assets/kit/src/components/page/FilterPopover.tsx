import type { ReactNode } from 'react';
import { Popover } from '@base-ui/react/popover';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import { cn } from '@/lib/utils';

export interface FilterPopoverProps {
  label: string;
  active?: boolean;
  children: ReactNode;
  width?: number;
}

export function FilterPopover({ label, active = false, children, width = 280 }: FilterPopoverProps) {
  return (
    <Popover.Root>
      <Popover.Trigger
        type="button"
        className={cn(
          'inline-flex min-h-8 items-center gap-1 rounded-full border px-3 text-[13px] transition-colors',
          active ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-dashed border-input text-muted-foreground hover:text-foreground',
        )}
      >
        <Plus className="size-3.5" aria-hidden />
        {label}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-[200]" sideOffset={6} align="start">
          <Popover.Popup
            style={{ width }}
            className="popup flex max-w-[calc(100vw-1rem)] flex-col gap-2 rounded-xl border border-input bg-popover p-2.5 text-start shadow-xl outline-none"
          >
            {children}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
