import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { nameOf, useDirectory, useMe } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { SelectFilter } from '@/components/filters';
import { Bars, StatusChips } from '@/components/ops';
import { ErrorAlert } from '@/components/shared';
import { PageSkeleton } from '@/components/skeleton';
import { formatNumber } from '@/lib/formatDate';
import { intlLocale } from '@/lib/intlLocale';
import { cn } from '@/lib/utils';
import { getInsights, type Period } from './mockApi';
import { Columns, Panel, RankList, Tiles, type Tile } from './parts';

export default function InsightsPage() {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const self = useMe();
  const [period, setPeriod] = useState<Period>('month');
  const [dept, setDept] = useState('');
  const query = useQuery({ queryKey: ['insights', period, dept], queryFn: () => getInsights(period, dept), placeholderData: keepPreviousData });
  const depts = [...new Set(people.filter((p) => p.level === 3).map((p) => p.dept))];
  const data = query.data;
  const change = (now: number, before: number, lowerIsBetter = false): Tile['change'] => {
    const by = before ? Math.round(((now - before) / before) * 100) : 0;
    return { text: `${by > 0 ? '+' : ''}${by}%`, dir: by > 0 ? 'up' : by < 0 ? 'down' : 'flat', good: lowerIsBetter ? by < 0 : by > 0 };
  };
  const day = new Intl.DateTimeFormat(intlLocale(), period === 'week' ? { weekday: 'short' } : { day: 'numeric', month: 'numeric' });
  const hint = t(`insights.versus.${period}`);
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-1.5">
        <StatusChips<Period> className="max-md:flex-1" label={t('insights.period')} value={period} onChange={setPeriod} chips={(['week', 'month', 'quarter'] as Period[]).map((value) => ({ value, label: t(`insights.periods.${value}`) }))} />
        <SelectFilter label={t('insights.dept')} value={dept} onChange={setDept} className="max-md:max-w-[130px]" options={[{ value: '', label: t('insights.allDepts') }, ...depts.map((d) => ({ value: d, label: d }))]} />
      </div>
      {query.isError ? <ErrorAlert error={query.error} /> : null}
      {data ? (
        <div className={cn('flex flex-col gap-2.5 transition-opacity', query.isPlaceholderData && 'opacity-55')}>
          <Tiles
            label={t('insights.title')}
            items={[
              { label: t('insights.done'), value: data.tiles.done, format: (n) => formatNumber(Math.round(n)), change: change(data.tiles.done, data.tiles.doneBefore), hint },
              { label: t('insights.value'), value: data.tiles.value, format: (n) => formatNumber(Math.round(n)), change: change(data.tiles.value, data.tiles.valueBefore), hint },
              { label: t('insights.rate'), value: data.tiles.rate, format: (n) => `${Math.round(n)}%`, change: change(data.tiles.rate, data.tiles.rateBefore), hint },
              { label: t('insights.hours'), value: data.tiles.hours, format: (n) => t('insights.hoursValue', { n: n.toFixed(1) }), change: change(data.tiles.hours, data.tiles.hoursBefore, true), hint },
            ]}
          />
          <div className="grid gap-2.5 xl:grid-cols-2">
            <Panel title={t('insights.perStep')} sub={t(`insights.periods.${period}`)}><Columns unit={t('insights.unit')} empty={t('insights.empty')} rows={data.days.map((d) => ({ id: String(d.at), label: day.format(d.at), value: d.value }))} /></Panel>
            <Panel title={t('insights.targets')} sub={t('insights.targetsHint')}><RankList empty={t('insights.empty')} rows={data.people.map((p) => ({ id: p.id, label: nameOf(p.id), note: `${p.done} / ${p.target}`, share: Math.round((p.done / p.target) * 100), mine: p.id === self.id, onClick: () => openSheet('person', p.id, nameOf(p.id)) }))} /></Panel>
            <Panel title={t('insights.funnel')}><Bars rows={data.funnel.map((x) => ({ id: x.id, label: t(`insights.steps.${x.id}`), value: x.value }))} /></Panel>
            <Panel title={t('insights.reasons')}><Bars tone="text-warning-text" rows={data.reasons.map((x) => ({ id: x.id, label: t(`insights.why.${x.id}`), value: x.value }))} /></Panel>
          </div>
        </div>
      ) : query.isError ? null : <PageSkeleton body="home" toolbar={false} />}
    </div>
  );
}
