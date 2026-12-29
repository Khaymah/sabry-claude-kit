import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { setBadge } from '@/app/badges';
import { useMe } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { useRequests } from './store';

export default function RequestsBadge() {
  const { t } = useTranslation();
  const rows = useRequests();
  const self = useMe();
  const before = useRef({ user: self.id, rows });
  const waiting = rows.filter((r) => r.stage === 'new').length;
  useEffect(() => setBadge('requests', waiting), [waiting]);
  useEffect(() => {
    const was = before.current;
    before.current = { user: self.id, rows };
    if (was.user !== self.id || was.rows === rows) return;
    const old = new Map(was.rows.map((r) => [r.id, r.owner]));
    const got = rows.filter((r) => r.owner === self.id && old.get(r.id) !== self.id);
    const first = got[0];
    if (first) toast.success(t('requests.arrived', { count: got.length, name: first.name }), { action: { label: t('requests.open'), onClick: () => openSheet('request', first.id, first.name) } });
  }, [rows, self.id, t]);
  return null;
}
