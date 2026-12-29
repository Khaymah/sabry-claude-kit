import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { nameOf, useDirectory } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { StatusBadge, StatusChips } from '@/components/ops';
import { SectionCard } from '@/components/page';
import { RowActionsMenu } from '@/components/shared';
import { SmartTable } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { downloadTable } from '@/lib/download';
import { ago, formatDate, formatTime } from '@/lib/formatDate';
import { useNow } from '@/lib/useNow';
import { dropMap, dropSchedule, dropTemplate, editTemplate, loadSpec, runAndDownload, seesOwn, setDraft, setOf, sizeText, switchSchedule, useIo, type Job } from './io';
import { LIST, ROW } from './look';
import { nextRun } from './spec';

export function TemplatesTab({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  useDirectory();
  const { templates, maps } = useIo();
  const list = templates.filter((x) => seesOwn(x.by, x.shared) && setOf(x.spec));
  const mine = maps.filter((m) => seesOwn(m.by));
  return (
    <div className="flex flex-col gap-2.5">
      <SectionCard title={`${t('dataIo.exportTemplates')} · ${list.length}`}>
        <p className="m-0 text-sm text-muted-foreground">{t('dataIo.templatesHint')}</p>
        {list.length ? (
          <ul className={LIST}>
            {list.map((x) => (
              <li key={x.id} data-template className={`${ROW} max-md:flex-wrap`}>
                <span className="min-w-0 flex-1 max-md:basis-full">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium text-strong" data-wrap>{x.name}<StatusBadge tone="gray">{t(setOf(x.spec)!.titleKey)}</StatusBadge>{x.shared ? <StatusBadge tone="info">{t('dataIo.shared')}</StatusBadge> : null}</span>
                  <span className="block text-[13px] text-muted-foreground">{x.note ? `${x.note} · ` : ''}{t('dataIo.columnCount', { count: x.spec.columns.length })} · {t('dataIo.filterCount', { count: x.spec.filters.length })}</span>
                  <span className="block text-xs text-muted-foreground">{nameOf(x.by)}{x.last ? ` · ${t('dataIo.lastUse', { when: ago(x.last) })}` : ''}</span>
                </span>
                <Button size="sm" className="h-9 max-md:flex-1" onClick={() => { if (runAndDownload(x.spec, x.name)) editTemplate(x.id, { uses: x.uses + 1, last: Date.now() }); }}>{t('dataIo.download')}</Button>
                <Button size="sm" variant="outline" className="h-9 max-md:flex-1" onClick={() => { loadSpec(x.spec, x.kind); onOpen(); }}>{t('dataIo.openEdit')}</Button>
                <RowActionsMenu actions={[
                  { id: 'plan', label: t('dataIo.sendRegularly'), onSelect: () => openSheet('exportSchedule', x.id, t('dataIo.newSchedule')) },
                  { id: 'edit', label: t('dataIo.nameShare'), hidden: !seesOwn(x.by), onSelect: () => openSheet('exportTemplate', x.id, t('dataIo.editTemplate')) },
                  { id: 'drop', label: t('common.delete'), tone: 'danger', separatorBefore: true, hidden: !seesOwn(x.by), onSelect: () => { const undo = dropTemplate(x.id); toast(t('dataIo.templateGone', { name: x.name }), { action: { label: t('common.undo'), onClick: undo } }); } },
                ]} />
              </li>
            ))}
          </ul>
        ) : <p className="m-0 text-sm text-muted-foreground">{t('dataIo.noTemplates')}</p>}
      </SectionCard>
      {mine.length ? (
        <SectionCard title={`${t('dataIo.importTemplates')} · ${mine.length}`}>
          <p className="m-0 text-sm text-muted-foreground">{t('dataIo.importTemplatesHint')}</p>
          <ul className={LIST}>{mine.map((m) => <li key={m.id} className={ROW}><span className="min-w-0 flex-1"><span className="block font-medium text-strong">{m.name}</span><span className="block text-[13px] text-muted-foreground">{Object.values(m.names).join(' · ')}</span></span><Button size="sm" variant="destructive" onClick={() => dropMap(m.id)}>{t('common.delete')}</Button></li>)}</ul>
        </SectionCard>
      ) : null}
    </div>
  );
}

export function SchedulesTab({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  const now = useNow(60_000);
  const list = useIo().schedules.filter((x) => seesOwn(x.by));
  return (
    <SectionCard title={`${t('dataIo.schedulesTitle')} · ${list.length}`} aside={<Button size="sm" className="h-9" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('exportSchedule', 'new', t('dataIo.newSchedule'))}>{t('dataIo.newSchedule')}</Button>}>
      {list.length ? (
        <ul className={LIST}>
          {list.map((x) => {
            const next = nextRun(x.every, x.time, now);
            return (
              <li key={x.id} className={ROW}>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-strong">{x.title}</span>
                  <span className="block text-[13px] text-muted-foreground">{t(`dataIo.every.${x.every}`)} · {x.on ? t('dataIo.nextRun', { when: `${formatDate(next)} · ${formatTime(next)}` }) : t('dataIo.paused')}</span>
                  <span className="block break-all text-xs text-muted-foreground"><bdi dir="ltr">{x.to.join(', ')}</bdi></span>
                </span>
                <Switch aria-label={t('dataIo.turnOn', { name: x.title })} checked={x.on} onCheckedChange={(on) => switchSchedule(x.id, on)} />
                <RowActionsMenu actions={[
                  { id: 'open', label: t('dataIo.seeContent'), onSelect: () => { loadSpec(x.spec, 'advanced'); onOpen(); } },
                  { id: 'drop', label: t('dataIo.stopReport'), tone: 'danger', separatorBefore: true, onSelect: () => { dropSchedule(x.id); toast.success(t('dataIo.reportStopped')); } },
                ]} />
              </li>
            );
          })}
        </ul>
      ) : <p className="m-0 text-sm text-muted-foreground">{t('dataIo.noSchedules')}</p>}
    </SectionCard>
  );
}

const TONE: Record<Job['status'], 'success' | 'info' | 'danger'> = { done: 'success', working: 'info', failed: 'danger' };
const STUCK = 5 * 60_000;

export function JobsTab() {
  const { t } = useTranslation();
  const now = useNow(30_000);
  const [type, setType] = useState<Job['type'] | 'all'>('all');
  const seen = useIo().jobs.filter((j) => seesOwn(j.by)).map((j) => (j.status === 'working' && now - j.at > STUCK ? { ...j, status: 'failed' as const } : j));
  const outcome = (j: Job) => (j.result ? (['added', 'again', 'skipped', 'bad'] as const).filter((k) => j.result![k]).map((k) => t(`dataIo.result.${k}`, { count: j.result![k] })).join(' · ') || '—' : t('dataIo.rows', { count: j.rows }));
  return (
    <SmartTable<Job>
      id="io-jobs"
      group="none"
      rows={type === 'all' ? seen : seen.filter((j) => j.type === type)}
      rowKey={(j) => j.id}
      sort={{ id: 'at', dir: 'DESC' }}
      emptyText={t('dataIo.noJobs')}
      lead={<StatusChips label={t('dataIo.type')} value={type} onChange={setType} chips={(['all', 'export', 'import'] as const).map((value) => ({ value, label: t(value === 'all' ? 'dataIo.all' : `dataIo.tab.${value}`), count: seen.filter((j) => value === 'all' || j.type === value).length }))} />}
      columns={[
        { id: 'title', label: t('dataIo.operation'), value: (j) => j.title, cell: (j) => <span className="flex min-w-0 flex-col items-start"><span className="font-medium text-strong">{t(`dataIo.tab.${j.type}`)}: {j.title}</span><bdi className="break-all text-xs text-muted-foreground">{j.file}</bdi></span> },
        { id: 'status', label: t('dataIo.status'), card: 'badge', value: (j) => t(`dataIo.state.${j.status}`), cell: (j) => <StatusBadge tone={TONE[j.status]}>{t(`dataIo.state.${j.status}`)}{j.status === 'working' ? ` ${j.progress}%` : ''}</StatusBadge> },
        { id: 'rows', label: t('dataIo.outcome'), card: 'wide', value: (j) => j.rows, out: outcome, cell: outcome },
        { id: 'by', label: t('dataIo.by'), value: (j) => nameOf(j.by), cell: (j) => nameOf(j.by) },
        { id: 'at', label: t('dataIo.time'), value: (j) => j.at, out: (j) => new Date(j.at), cell: (j) => <span>{formatDate(j.at)} · {formatTime(j.at)}</span> },
        { id: 'size', label: t('dataIo.size'), value: (j) => j.size, cell: (j) => <bdi dir="ltr">{sizeText(j.size)}</bdi> },
      ]}
      actions={(j) => (
        <RowActionsMenu actions={[
          { id: 'again', label: t('dataIo.downloadFresh'), hidden: !j.spec, onSelect: () => runAndDownload(j.spec!, j.title) },
          { id: 'keep', label: t('dataIo.keep'), hidden: !j.spec, onSelect: () => { setDraft({ spec: j.spec!, kind: 'advanced' }); openSheet('exportTemplate', 'new', t('dataIo.keep')); } },
          { id: 'report', label: t('dataIo.downloadLeft'), hidden: !j.report?.length, onSelect: () => downloadTable(t('dataIo.reportName'), [t('dataIo.line'), t('people.name'), t('dataIo.reason')], j.report!) },
        ]} />
      )}
    />
  );
}
