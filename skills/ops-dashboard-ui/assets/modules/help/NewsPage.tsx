import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StatusBadge, StatusChips, type StatusTone } from '@/components/ops';
import { SectionCard } from '@/components/page';
import { formatDate } from '@/lib/formatDate';
import { cn } from '@/lib/utils';
import { GoTo } from './GoTo';
import { RELEASES, type ChangeKind } from './content';
import { seeReleases, useUnseen } from './seen';

const TONE: Record<ChangeKind, StatusTone> = { new: 'success', better: 'info', fix: 'warning' };
const KINDS = Object.keys(TONE) as ChangeKind[];

export default function NewsPage() {
  const { t } = useTranslation();
  const [kind, setKind] = useState<ChangeKind | 'all'>('all');
  const unseen = useUnseen();
  const [fresh] = useState(unseen);
  useEffect(() => seeReleases(), []);
  const count = (k: ChangeKind | 'all') => RELEASES.flatMap((r) => r.changes).filter((c) => k === 'all' || c.kind === k).length;
  const shown = RELEASES.map((r, i) => ({ ...r, isNew: i < fresh, changes: r.changes.filter((c) => kind === 'all' || c.kind === kind) })).filter((r) => r.changes.length);
  return (
    <div className="flex flex-col gap-2.5">
      <StatusChips<ChangeKind | 'all'> label={t('help.changeKind')} value={kind} onChange={setKind} chips={[{ value: 'all', label: t('help.all'), count: count('all') }, ...KINDS.map((k) => ({ value: k, label: t(`help.kind.${k}`), count: count(k) }))]} />
      <ol className="m-0 flex list-none flex-col p-0">
        {shown.map((r, i) => (
          <li key={r.version} className="relative grid gap-x-4 pb-3 sm:grid-cols-[120px_minmax(0,1fr)]">
            <div className="flex items-baseline gap-2 pb-1.5 sm:flex-col sm:gap-0.5 sm:pt-3 sm:text-end">
              <bdi className="w-full text-lg font-semibold tabular-nums text-strong max-sm:w-auto">{r.version}</bdi>
              <span className="w-full text-xs text-muted-foreground">{formatDate(`${r.at}T12:00`)}</span>
            </div>
            <SectionCard className={cn('relative !p-3.5', r.isNew && 'border-primary-text/50')}>
              <span aria-hidden className="absolute -start-[13px] top-5 size-2.5 rounded-full bg-primary-text max-sm:hidden" />
              {i < shown.length - 1 ? <span aria-hidden className="absolute -start-[9px] top-8 h-[calc(100%-8px)] w-px bg-input max-sm:hidden" /> : null}
              <h2 className="m-0 flex flex-wrap items-center gap-2 text-[17px] font-semibold text-strong">{r.title}{r.isNew ? <span className="shrink-0 whitespace-nowrap rounded-full bg-primary-text/15 px-2 py-0.5 text-xs font-medium text-primary-text">{t('help.unseen')}</span> : null}</h2>
              <ul className="m-0 flex list-none flex-col p-0">
                {r.changes.map((c) => <li key={c.text} className="flex min-h-10 flex-wrap items-center gap-2 border-b border-row-line py-1 text-sm last:border-0"><span className="min-w-[72px] shrink-0"><StatusBadge tone={TONE[c.kind]}>{t(`help.kind.${c.kind}`)}</StatusBadge></span><span className="min-w-[180px] flex-1 text-foreground">{c.text}</span><GoTo page={c.page} label={t('help.try')} /></li>)}
              </ul>
            </SectionCard>
          </li>
        ))}
      </ol>
    </div>
  );
}
