import { useTranslation } from 'react-i18next';
import { useAccess } from '@/app/access';
import { useUrlTab } from '@/components/page';
import { PageTabs } from '@/components/shared';
import { ExportTab } from './ExportTab';
import { ImportTab } from './ImportTab';
import { JobsTab, SchedulesTab, TemplatesTab } from './LibraryTabs';
import { TARGETS, seesOwn, useIo, type IoTab } from './io';

export default function DataPage() {
  const { t } = useTranslation();
  const { can } = useAccess();
  const io = useIo();
  const ids: IoTab[] = [...(can('data.export') ? (['export', 'templates', 'schedules'] as const) : []), ...(can('data.import') && TARGETS.length ? (['import'] as const) : []), 'jobs'];
  const [tab, setTab] = useUrlTab<IoTab>(ids, ids[0]!);
  const counts: Partial<Record<IoTab, number>> = { templates: io.templates.filter((x) => seesOwn(x.by, x.shared)).length, schedules: io.schedules.filter((x) => seesOwn(x.by)).length, jobs: io.jobs.filter((x) => seesOwn(x.by)).length };
  const open = () => setTab('export');
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <PageTabs<IoTab> label={t('dataIo.title')} active={tab} onSelect={setTab} tabs={ids.map((id) => ({ id, label: t(`dataIo.tab.${id}`), count: counts[id] }))} />
      {tab === 'export' ? <ExportTab /> : tab === 'templates' ? <TemplatesTab onOpen={open} /> : tab === 'schedules' ? <SchedulesTab onOpen={open} /> : tab === 'import' ? <ImportTab onJobs={() => setTab('jobs')} /> : <JobsTab />}
    </div>
  );
}
