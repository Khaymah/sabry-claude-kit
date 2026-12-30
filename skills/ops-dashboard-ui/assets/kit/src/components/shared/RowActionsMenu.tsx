import { useContext, type ComponentType } from 'react';
import { Menu } from '@base-ui/react/menu';
import { useTranslation } from 'react-i18next';
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.mjs';
import { cn } from '@/lib/utils';
import { RowExtraActions } from './rowExtraActions';

export interface RowAction {
  id: string;
  label: string;
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  onSelect: () => void;
  tone?: 'default' | 'danger';
  disabled?: boolean;
  hidden?: boolean;
  separatorBefore?: boolean;
}

export function RowActionsMenu({ actions, label }: { actions: RowAction[]; label?: string }) {
  const { t } = useTranslation();
  const extra = useContext(RowExtraActions);
  const visible = [...actions, ...extra].filter((action) => !action.hidden);
  if (visible.length === 0) return null;
  const title = label ?? t('common.actions');
  return (
    <span data-prevent-row-click onClick={(event) => event.stopPropagation()} className="inline-flex">
      <Menu.Root>
        <Menu.Trigger
          aria-label={title}
          title={title}
          className="flex size-8 items-center justify-center rounded-lg border border-input text-muted-foreground transition-colors hover:bg-accent hover:text-strong data-[popup-open]:bg-accent data-[popup-open]:text-strong"
        >
          <MoreHorizontal className="size-4" aria-hidden />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="z-[300]" sideOffset={6} align="end" collisionPadding={8}>
            <Menu.Popup className="popup max-h-[min(70dvh,380px)] min-w-[220px] overflow-y-auto rounded-xl border border-input bg-popover p-1 text-popover-foreground shadow-xl outline-none">
              {visible.map((action) => {
                const Icon = action.icon;
                return (
                  <div key={action.id}>
                    {action.separatorBefore ? <Menu.Separator className="my-1 h-px bg-border" /> : null}
                    <Menu.Item
                      disabled={action.disabled}
                      onClick={action.onSelect}
                      className={cn(
                        'flex min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-start text-sm outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent',
                        action.tone === 'danger' ? 'text-danger-text' : 'text-foreground',
                      )}
                    >
                      {Icon ? <Icon className={cn('size-4 shrink-0', action.tone === 'danger' ? '' : 'text-muted-foreground')} aria-hidden /> : null}
                      {action.label}
                    </Menu.Item>
                  </div>
                );
              })}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </span>
  );
}
