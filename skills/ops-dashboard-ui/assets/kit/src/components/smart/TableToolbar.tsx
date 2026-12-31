import type { ComponentProps, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Download from 'lucide-react/dist/esm/icons/download.mjs';
import { cn } from '@/lib/utils';
import { ColumnsMenu } from './ColumnsMenu';

export interface TableToolbarProps {
  lead?: ReactNode;
  roomy: boolean;
  help?: ReactNode;
  find: ReactNode;
  filters: ReactNode;
  onExport?: () => void;
  exports: boolean;
  menu: ComponentProps<typeof ColumnsMenu>;
  action?: ReactNode;
}

export function TableToolbar({ lead, roomy, help, find, filters, onExport, exports, menu, action }: TableToolbarProps) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      {lead ? <div className={cn('flex min-w-0 max-w-full items-center gap-1', roomy ? 'flex-[999_1_max-content]' : 'flex-[999_1_440px]')}><div className="min-w-0">{lead}</div>{help}</div> : null}
      <div className={cn('flex min-w-0 max-w-full flex-wrap items-center gap-1.5', lead ? 'flex-[1_1_auto]' : 'flex-1')}>
        {find}
        {filters}
        <span className="ms-auto max-sm:hidden" aria-hidden />
        {lead ? null : help}
        {exports ? <button type="button" aria-label={t('smart.export')} title={t('smart.export')} disabled={!onExport} onClick={onExport} className="disabled:opacity-50 flex size-8 shrink-0 items-center justify-center rounded-[10px] border border-input text-muted-foreground hover:bg-accent hover:text-strong"><Download className="size-4" aria-hidden /></button> : null}
        <ColumnsMenu {...menu} />
        {action}
      </div>
    </div>
  );
}
