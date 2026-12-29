import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { useMe } from '@/app/directory';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { submit } from '@/lib/submit';
import { NewPassword, PasswordField } from './NewPassword';
import { passwordChecks } from './identity';
import { endSessions, passwordFits, setPassword } from './store';

export default function PasswordSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const self = useMe();
  const [current, setCurrent] = useState('');
  const [value, setValue] = useState('');
  const [again, setAgain] = useState('');
  const [problem, setProblem] = useState('');
  const save = () => {
    if (!passwordFits(self.id, current)) return setProblem(t('access.wrong.current'));
    if (current === value) return setProblem(t('access.wrong.sameAsOld'));
    setPassword(self.id, value);
    endSessions(self.id);
    toast.success(t('access.changed'));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} disabled={!current || passwordChecks(value, again).some((c) => !c.ok)} />}>
      <div className="flex flex-col gap-3">
        <input type="text" autoComplete="username" className="hidden" readOnly value={self.username ?? self.email} />
        <PasswordField id="pw-now" label={t('access.current')} hint={problem || undefined} value={current} onChange={(v) => { setCurrent(v); setProblem(''); }} />
        <NewPassword label={t('access.newPassword')} value={value} again={again} onValue={(v) => { setValue(v); setProblem(''); }} onAgain={setAgain} />
        <p className="m-0 text-[13px] text-muted-foreground">{t('access.onlyHere')}</p>
      </div>
    </LayerSheet>
  );
}
