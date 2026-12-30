import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import { useMe } from '@/app/directory';
import { MODULES } from '@/app/modules';
import { signOut } from '@/app/session';
import { useSheets } from '@/app/sheets';
import { iAm, iLeave } from './live';
import { recordOf } from './records';

const VIEWS: Record<string, string | undefined> = Object.fromEntries([['person', 'person'], ...MODULES.flatMap((m) => Object.entries(m.sheets ?? {}).map(([kind, def]) => [kind, def.views]))]);

export default function Presence() {
  const { t } = useTranslation();
  const self = useMe();
  const { pathname } = useLocation();
  const top = useSheets().filter((s) => s.open && recordOf(VIEWS[s.kind], s.id)).at(-1);
  const view = top ? recordOf(VIEWS[top.kind], top.id) : null;
  useEffect(() => iAm({ user: self.id, page: pathname, view, title: top?.title ?? '' }), [self.id, pathname, view, top?.title]);
  useEffect(() => iLeave, []);
  useEffect(() => {
    if (self.active) return;
    toast.error(t('live.stopped'));
    signOut('disabled');
  }, [self.active, t]);
  return null;
}
