import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import { StatusBadge } from '@/components/ops';
import { usePreferences } from './preferences';

export type Scene = 'page' | 'record';

const GROUPS = [['overview', 'records', 'calendar'], ['reports', 'goals']];
const ACTIVE = 'records';
const TONES = ['warning', 'info', 'success', 'warning', 'gray', 'warning', 'success', 'warning'] as const;
const WIDTH: Record<string, string> = { md: '42%', lg: '56%', xl: '72%' };

function MiniRecord({ long }: { long: boolean }) {
  const { t } = useTranslation();
  const block = (title: string, lines: number) => (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border p-2">
      <span className="text-[13px] font-semibold text-strong">{title}</span>
      {Array.from({ length: lines }, (_, i) => <span key={i} className={cn('h-1.5 rounded-full bg-input', i % 2 ? 'w-3/5' : 'w-11/12')} />)}
    </div>
  );
  return (
    <>
      <div className="flex items-center justify-between border-b border-border pb-2"><span className="text-base font-semibold text-strong">{t('settings.preview.name', { n: 1 })}</span><StatusBadge tone="warning">{t('settings.preview.tone.warning')}</StatusBadge></div>
      {long ? null : <div className="flex gap-3 border-b border-border text-[13px]"><span className="border-b-2 border-primary-text pb-1 font-semibold text-strong">{t('settings.preview.todo')}</span><span className="text-muted-foreground">{t('settings.preview.details')}</span><span className="text-muted-foreground">{t('settings.preview.log')}</span></div>}
      <div className="ai-card rounded-lg p-2 text-[13px]"><span>{t('settings.preview.insight')}</span></div>
      {block(t('settings.preview.todo'), long ? 1 : 3)}
      {long ? <>{block(t('settings.preview.details'), 1)}{block(t('settings.preview.log'), 1)}</> : null}
      {long ? null : <span className="mt-auto flex h-8 shrink-0 items-center justify-center self-end rounded-lg bg-primary px-4 text-[13px] font-medium text-primary-foreground">{t('common.save')}</span>}
    </>
  );
}

export function SettingsPreview({ scene, onScene }: { scene: Scene; onScene: (scene: Scene) => void }) {
  const { t, i18n } = useTranslation();
  const side = i18n.dir() === 'rtl' ? 1 : -1;
  const prefs = usePreferences();
  const roomy = prefs.density === 'roomy';
  const record = scene === 'record';
  const peek = prefs.layers === 'wide' ? 90 : 18;
  return (
    <section aria-label={t('settings.preview.title')} className="pb-2 pt-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[13px] text-muted-foreground">{t('settings.preview.title')}</span>
        <span role="group" aria-label={t('settings.preview.title')} className="flex gap-1 text-[13px]">
          {([['page', t('settings.preview.page')], ['record', t('settings.record')]] as const).map(([id, label]) => (
            <button key={id} type="button" aria-pressed={scene === id} onClick={() => onScene(id)} className={cn('h-8 rounded-lg px-2.5', scene === id ? 'bg-accent text-primary-text' : 'text-muted-foreground hover:text-strong')}>{label}</button>
          ))}
        </span>
      </div>
      <div aria-hidden data-preview={scene} className="pointer-events-none relative h-[188px] select-none overflow-hidden rounded-xl border border-input">
        <div style={{ zoom: 0.62 }} className="absolute inset-0 flex bg-background text-foreground">
          <div className="flex w-[150px] shrink-0 flex-col max-md:hidden gap-1 border-e border-border bg-sidebar p-2.5">
            <span className="flex items-center gap-2 pb-1.5 text-sm font-semibold text-strong"><span className="flex size-7 items-center justify-center rounded-lg bg-primary text-xs text-primary-foreground">{t('app.brandTitle').charAt(0)}</span>{t('app.brandTitle')}</span>
            {GROUPS.map((items, g) => (
              <div key={items[0]} className="flex flex-col gap-0.5">
                {g ? <span className="flex justify-between px-1 pt-1 text-xs text-muted-foreground">{t('settings.preview.section')}{prefs.menu === 'fold' ? <span>+</span> : null}</span> : null}
                {g && prefs.menu === 'fold' ? null : items.map((item) => (
                  <span key={item} className={cn('relative flex h-8 items-center rounded-lg px-2.5 text-[13px]', item === ACTIVE ? 'nav-active font-semibold text-primary-text' : 'text-foreground/80')}>
                    {item === ACTIVE ? <span className="nav-pill h-full" /> : null}<span className="relative">{t(`settings.preview.nav.${item}`)}</span>
                  </span>
                ))}
              </div>
            ))}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2 p-2.5">
            <div className="flex items-center gap-1.5 text-[13px]">
              <span className="rounded-full border border-primary-text bg-primary-text/12 px-2.5 py-1 text-primary-text">{t('settings.preview.all')}</span>
              <span className="rounded-full border border-input px-2.5 py-1 text-muted-foreground">{t('settings.preview.tone.warning')}</span>
              <span className="ms-auto rounded-lg bg-primary px-3 py-1 font-medium text-primary-foreground">{t('records.create')}</span>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-border bg-card text-[13px]">
              {TONES.map((tone, i) => (
                <div key={i} className={cn('flex items-center justify-between border-b border-row-line px-3', prefs.motion === 'on' && 'transition-[padding] duration-300', roomy ? 'py-3' : 'py-1')}><span className="font-medium text-strong">{t('settings.preview.name', { n: i + 1 })}</span><StatusBadge tone={tone}>{t(`settings.preview.tone.${tone}`)}</StatusBadge></div>
              ))}
            </div>
          </div>
          <div className={cn('absolute inset-0 bg-black/50', prefs.motion === 'on' && 'transition-opacity duration-300', record ? 'opacity-100' : 'opacity-0')} />
          {[1, 0].map((depth) => (
            <div
              key={depth}
              data-mini-sheet={depth}
              style={{ width: WIDTH[prefs.width], transform: record ? `translateX(${depth * peek * side}px)` : `translateX(${-112 * side}%)` }}
              className={cn('absolute inset-y-1.5 end-1.5 flex flex-col gap-2 overflow-hidden rounded-2xl border border-input bg-card p-3 shadow-float', depth && 'brightness-75', prefs.motion === 'on' && 'transition-[transform,width] duration-300')}
            >
              {depth ? <span className="text-base font-semibold text-strong">{t('settings.preview.name', { n: 2 })}</span> : <MiniRecord long={prefs.profile === 'long'} />}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
