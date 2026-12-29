import { useId, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import Check from 'lucide-react/dist/esm/icons/check.mjs';
import { PageTabs } from '@/components/shared';
import { Sheet } from '@/components/sheet';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { originOf, revealTheme } from '@/lib/themeReveal';
import { cn } from '@/lib/utils';
import { ACCENTS, DEFAULT_ACCENT, accentTokens } from './accent';
import { PREFERENCES, isDefault, resetPreferences, restorePreferences, setPreference, usePreferences, type PreferenceId } from './preferences';
import { Segmented, SettingGroup, SettingRow } from './SettingControls';
import { SettingsPreview, type Scene } from './SettingsPreview';

type Tab = 'look' | 'view' | 'account';
const OF: Partial<Record<Tab, PreferenceId[]>> = { look: ['mode', 'accent', 'font', 'glow'], view: ['density', 'menu', 'motion', 'width', 'profile', 'layers'] };
const FONTS: Record<string, string> = { alexandria: "[font-family:'Alexandria_Variable']", plex: "[font-family:'IBM_Plex_Sans_Arabic']" };

function Toggle({ id, on = 'on', off = 'off' }: { id: PreferenceId; on?: string; off?: string }) {
  const { t } = useTranslation();
  const prefs = usePreferences();
  const field = useId();
  return (
    <SettingRow label={t(`settings.${id}.label`)} hint={t(`settings.${id}.hint`)} htmlFor={field}>
      <Switch id={field} checked={prefs[id] === on} onCheckedChange={(next) => setPreference(id, next ? on : off)} />
    </SettingRow>
  );
}

function Pick({ id, hint, look }: { id: PreferenceId; hint?: boolean; look?: Record<string, string> }) {
  const { t } = useTranslation();
  const prefs = usePreferences();
  const label = t(`settings.${id}.label`);
  return (
    <SettingRow label={label} hint={hint ? t(`settings.${id}.hint`) : undefined}>
      <Segmented
        label={label}
        value={prefs[id]}
        onChange={(v, origin) => (id === 'mode' ? revealTheme(() => setPreference(id, v), origin) : setPreference(id, v))}
        options={PREFERENCES[id].map((value) => ({ value, label: t(`settings.${id}.${value}`), className: look?.[value] }))}
      />
    </SettingRow>
  );
}

function Look() {
  const { t, i18n } = useTranslation();
  const prefs = usePreferences();
  const name = useId();
  const mode = prefs.mode as 'dark' | 'light';
  const shade = (value: string, hex: string) => (value === DEFAULT_ACCENT ? { accent: hex, onAccent: 'var(--on-aurora)' } : accentTokens(hex, mode));
  return (
    <>
      <SettingGroup title={t('settings.accent.label')} aside={<span className="text-sm text-primary-text">{t(`settings.accent.${prefs.accent}`)}</span>}>
        <p className="m-0 text-[13px] text-muted-foreground">{t('settings.accent.hint')}</p>
        <div role="radiogroup" aria-label={t('settings.accent.label')} className="grid grid-cols-6 justify-items-center gap-y-3 py-2 sm:grid-cols-11">
          {ACCENTS.map((a) => {
            const c = shade(a.value, a.hex);
            const on = a.value === prefs.accent;
            const label = t(`settings.accent.${a.value}`);
            return (
              <label key={a.value} title={label} style={{ background: c.accent, color: c.onAccent }} className={cn('relative flex size-10 sm:size-9 cursor-pointer items-center justify-center rounded-full ring-offset-[3px] ring-offset-card transition-shadow has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring', on && 'ring-2 ring-strong')}>
                <input type="radio" name={name} value={a.value} aria-label={label} checked={on} onChange={() => setPreference('accent', a.value)} className="absolute inset-0 cursor-pointer opacity-0" />
                {on ? <Check className="size-5" aria-hidden /> : null}
              </label>
            );
          })}
        </div>
      </SettingGroup>
      <SettingGroup>
        <Pick id="mode" />
        <SettingRow label={t('common.language')}><Segmented label={t('common.language')} value={i18n.resolvedLanguage ?? 'en'} onChange={(lng) => void i18n.changeLanguage(lng)} options={[{ value: 'ar', label: 'العربية' }, { value: 'en', label: 'English' }]} /></SettingRow>
        <Pick id="font" look={FONTS} />
        <Toggle id="glow" />
      </SettingGroup>
    </>
  );
}

function View() {
  const { t } = useTranslation();
  return (
    <>
      <SettingGroup title={t('settings.pages')}>
        <Pick id="density" hint />
        <Toggle id="menu" on="fold" off="open" />
        <Toggle id="motion" />
      </SettingGroup>
      <SettingGroup title={t('settings.record')}>
        <Pick id="width" hint />
        <Pick id="profile" />
        <Pick id="layers" hint />
      </SettingGroup>
    </>
  );
}

export function SettingsSheet({ open, onClose, account }: { open: boolean; onClose: () => void; account?: ReactNode }) {
  const { t } = useTranslation();
  const prefs = usePreferences();
  const [tab, setTab] = useState<Tab>('look');
  const [scene, setScene] = useState<Scene>('page');
  const [seen, setSeen] = useState(prefs);
  if (seen !== prefs) {
    setSeen(prefs);
    const changed = OF.view!.filter((id) => seen[id] !== prefs[id]);
    if (changed.length === 1 && changed[0] !== 'motion') setScene(['width', 'profile', 'layers'].includes(changed[0]!) ? 'record' : 'page');
  }
  const ids = OF[tab];
  const reset = (event: MouseEvent<HTMLElement>) => {
    const before = prefs;
    const update = () => resetPreferences(ids!);
    if (ids!.includes('mode') && before.mode !== PREFERENCES.mode[0]) revealTheme(update, originOf(event));
    else update();
    toast.success(t('settings.restored'), {
      action: {
        label: t('common.undo'),
        onClick: (e) => (before.mode === document.documentElement.dataset.dMode ? restorePreferences(before) : revealTheme(() => restorePreferences(before), originOf(e))),
      },
    });
  };
  const tabs: Tab[] = account ? ['look', 'view', 'account'] : ['look', 'view'];
  return (
    <Sheet
      open={open}
      onClose={onClose}
      size="md"
      fixedHeight
      title={t('settings.title')}
      description={t('settings.description')}
      tabs={<><PageTabs<Tab> scroll label={t('settings.title')} active={tab} onSelect={setTab} tabs={tabs.map((id) => ({ id, label: t(`settings.tabs.${id}`) }))} />{ids ? <SettingsPreview scene={scene} onScene={setScene} /> : null}</>}
    >
      <div key={tab} className="tab-enter flex flex-col px-1 pb-4">
        {tab === 'look' ? <Look /> : null}
        {tab === 'view' ? <View /> : null}
        {tab === 'account' ? account : null}
        {ids ? <Button variant="ghost" size="sm" className="mt-3 h-9 self-start text-muted-foreground" disabled={isDefault(prefs, ids)} onClick={reset}>{t('settings.restore')}</Button> : null}
      </div>
    </Sheet>
  );
}
