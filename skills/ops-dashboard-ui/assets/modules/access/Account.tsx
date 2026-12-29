import { useTranslation } from 'react-i18next';
import { useMe } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { Button } from '@/components/ui/button';
import { ago } from '@/lib/formatDate';
import { SettingGroup, SettingRow } from '@/preferences/SettingControls';
import { endSessions, useSecurity } from './store';

export default function Account() {
  const { t } = useTranslation();
  const self = useMe();
  const { twoStep, sessions } = useSecurity();
  const mine = sessions[self.id] ?? [];
  return (
    <>
      <SettingGroup title={t('access.signIn')}>
        <SettingRow label={t('access.password')} hint={t('access.passwordHint')}><Button size="sm" variant="outline" className="h-9" aria-haspopup="dialog" onClick={() => openSheet('password', self.id, t('access.changePassword'))}>{t('access.change')}</Button></SettingRow>
        <SettingRow label={t('access.twoStep')} hint={t(twoStep[self.id] ? 'access.twoStepOn' : 'access.twoStepOff')}><Button size="sm" variant="outline" className="h-9" aria-haspopup="dialog" onClick={() => openSheet('twoStep', self.id, t('access.twoStep'))}>{t(twoStep[self.id] ? 'access.manage' : 'access.turnOnShort')}</Button></SettingRow>
      </SettingGroup>
      <SettingGroup title={t('access.sessions')} aside={mine.length > 1 ? <Button size="sm" variant="ghost" onClick={() => endSessions(self.id)}>{t('access.endAll')}</Button> : undefined}>
        <SettingRow label={t('access.thisDevice')} hint={t('access.now')}><span /></SettingRow>
        {mine.map((s) => <SettingRow key={s.id} label={s.device} hint={`${s.place} · ${ago(s.at)}`}><Button size="sm" variant="outline" className="h-9" onClick={() => endSessions(self.id, s.id)}>{t('access.end')}</Button></SettingRow>)}
      </SettingGroup>
    </>
  );
}
