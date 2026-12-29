import { useContext, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Maximize2 from 'lucide-react/dist/esm/icons/maximize-2.mjs';
import Minimize2 from 'lucide-react/dist/esm/icons/minimize-2.mjs';
import { Sheet, type SheetProps } from '@/components/sheet';
import { Button } from '@/components/ui/button';
import { SheetFrameContext } from './sheetFrame';
import { closeAbove, closeSheet, useSheets, type OpenSheet } from './sheets';

export interface LayerSheetProps extends Omit<SheetProps, 'open' | 'onClose' | 'title' | 'trail'> {
  sheet: OpenSheet;
  title?: ReactNode;
  expandable?: boolean;
}

export function LayerSheet({ sheet, title, expandable, size, headerExtra, headerContent, children, ...rest }: LayerSheetProps) {
  const { t } = useTranslation();
  const { locked, banner, peers } = useContext(SheetFrameContext);
  const below = useSheets().filter((s) => s.open && s.key < sheet.key);
  const [full, setFull] = useState(false);
  const Icon = full ? Minimize2 : Maximize2;
  const label = t(full ? 'sheets.shrink' : 'sheets.expand');
  return (
    <Sheet
      {...rest}
      {...(locked ? { onSubmit: undefined, footer: <Button type="button" variant="outline" onClick={() => closeSheet(sheet.key)}>{t('common.close')}</Button> } : {})}
      open={sheet.open}
      onClose={() => closeSheet(sheet.key)}
      title={title ?? sheet.title}
      size={full ? 'full' : size}
      headerContent={headerContent || peers ? <>{headerContent}{peers}</> : undefined}
      trail={below.length ? (
        <nav aria-label={t('sheets.trail')} className="mb-0.5 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
          {below.map((s) => (
            <span key={s.key} className="flex items-center gap-1">
              <button type="button" onClick={() => closeAbove(s.key)} className="min-h-6 max-w-[160px] truncate rounded px-0.5 text-primary-text underline-offset-4 hover:underline">{s.title}</button>
              <span aria-hidden>/</span>
            </span>
          ))}
        </nav>
      ) : null}
      headerExtra={
        <>
          {headerExtra}
          {expandable ? <button type="button" aria-label={label} title={label} onClick={() => setFull(!full)} className="hidden size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-strong sm:flex"><Icon className="size-4" aria-hidden /></button> : null}
        </>
      }
    >
      {locked ? <>{banner}<fieldset disabled className="m-0 mt-3 min-w-0 border-0 p-0 opacity-70">{children}</fieldset></> : children}
    </Sheet>
  );
}
