import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { useMe } from '@/app/directory';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { Button } from '@/components/ui/button';
import { submit } from '@/lib/submit';
import { PasswordField } from './NewPassword';
import { EnrollSteps, SpareCodes } from './TwoStep';
import { disableTwoStep, enableTwoStep, newCodes, passwordFits, useSecurity } from './store';

export default function TwoStepSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const self = useMe();
  const { twoStep, must } = useSecurity();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [password, setPassword] = useState('');
  const [wrong, setWrong] = useState(false);
  const now = twoStep[self.id];
  const guard = (then: () => void) => (passwordFits(self.id, password) ? then() : setWrong(true));
  if (codes) return <LayerSheet sheet={sheet} size="sm" title={t('access.spareCodes')} footer={<Button type="button" onClick={() => closeSheet(sheet.key)}>{t('access.kept')}</Button>}><div className="flex flex-col gap-3"><SpareCodes codes={codes} /></div></LayerSheet>;
  if (!now) return <LayerSheet sheet={sheet} size="sm" description={t('access.why')}><EnrollSteps user={self} onDone={(next) => { setCodes(next); toast.success(t('access.isOn')); }} /></LayerSheet>;
  const renew = () => { const next = newCodes(); enableTwoStep(self.id, { ...now, codes: next }); setCodes(next); };
  return (
    <LayerSheet sheet={sheet} size="sm" description={t('access.twoStepOn')} onSubmit={submit(() => guard(renew))} footer={<Button type="submit" disabled={!password}>{t('access.newSpare')}</Button>}>
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm text-muted-foreground">{t('access.spareLeft', { count: now.codes.length })}</p>
        <PasswordField id="tw-pass" label={t('access.passwordToConfirm')} hint={wrong ? t('access.wrong.current') : undefined} value={password} onChange={(v) => { setPassword(v); setWrong(false); }} />
        {must.includes(self.role) ? <p className="m-0 text-[13px] text-muted-foreground">{t('access.cannotStop')}</p> : <Button type="button" variant="destructive" size="sm" className="h-9 self-start" disabled={!password} onClick={() => guard(() => { disableTwoStep(self.id); toast.success(t('access.isOff')); closeSheet(sheet.key); })}>{t('access.turnOff')}</Button>}
      </div>
    </LayerSheet>
  );
}
