import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { SheetDef } from '@/app/module';
import { SheetFrameContext } from '@/app/sheetFrame';
import type { OpenSheet } from '@/app/sheets';
import { useEditLock } from './live';
import { LockBanner, RecordPeers } from './marks';
import { recordOf } from './records';

export function SheetLock({ sheet, def, children }: { sheet: OpenSheet; def: SheetDef; children: ReactNode }) {
  const { t } = useTranslation();
  const lock = useEditLock(sheet.open ? recordOf(def.edits, sheet.id) : null);
  const viewed = recordOf(def.views, sheet.id);
  const [was, setWas] = useState(lock);
  const [round, setRound] = useState(0);
  if (was !== lock) {
    setWas(lock);
    if (was && !lock && sheet.open) setRound(round + 1);
  }
  useEffect(() => { if (round) toast.success(t('live.free')); }, [round, t]);
  return (
    <SheetFrameContext value={{ locked: Boolean(lock), banner: lock ? <LockBanner by={lock} /> : null, peers: viewed ? <RecordPeers record={viewed} className="mt-1.5" /> : null }}>
      <Fragment key={round}>{children}</Fragment>
    </SheetFrameContext>
  );
}
