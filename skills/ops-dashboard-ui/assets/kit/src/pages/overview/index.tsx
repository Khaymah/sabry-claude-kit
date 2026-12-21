import { lazy, Suspense, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { KpiTile, MetricGrid, SectionCard } from '@/components/page';
import { ErrorAlert } from '@/components/shared';
import { ChartCardSkeleton, SkeletonLine } from '@/components/skeleton';
import { intlLocale } from '@/lib/intlLocale';
import { getOverview } from './mockApi';

const OverviewCharts = lazy(() => import('./Charts'));
const PENDING = { text: '', dir: 'flat' as const };

function change(value: number, previous: number, format: Intl.NumberFormat, vs: string) {
  const diff = value - previous;
  return { text: `${diff > 0 ? '+' : diff < 0 ? '−' : '±'}${format.format(Math.abs(diff))} ${vs}`, dir: diff > 0 ? ('up' as const) : diff < 0 ? ('down' as const) : ('flat' as const) };
}

export default function OverviewPage() {
  const { t } = useTranslation();
  const overview = useQuery({ queryKey: ['overview'], queryFn: getOverview });
  const data = overview.data;
  const loading = overview.isPending;
  const num = useMemo(() => new Intl.NumberFormat(intlLocale()), []);
  const money = useMemo(() => new Intl.NumberFormat(intlLocale(), { style: 'currency', currency: 'EGP', maximumFractionDigits: 0 }), []);
  const pct = useMemo(() => new Intl.NumberFormat(intlLocale(), { style: 'percent', maximumFractionDigits: 1 }), []);
  const vs = t('overview.vsLastMonth');
  const days = (n: number) => t('records.kpi.days', { count: n, formatted: num.format(n) });

  const needs = [
    { key: 'new', label: t('overview.needs.new'), value: data?.needs.new, hint: data ? t('overview.needs.oldest', { age: days(data.needs.oldestNewDays) }) : '', to: '/records?status=new' },
    { key: 'blocked', label: t('overview.needs.blocked'), value: data?.needs.blocked, hint: data ? t('overview.needs.share', { share: pct.format(data.needs.blockedShare) }) : '', to: '/records?status=blocked', tone: 'danger' as const },
    { key: 'stale', label: t('overview.needs.stale'), value: data?.needs.stale, hint: data ? t('overview.needs.ofActive', { formatted: num.format(data.needs.active) }) : '', to: '/records?status=active', tone: 'warning' as const },
    { key: 'blockedAmount', label: t('overview.needs.blockedAmount'), money: data?.needs.blockedAmount, hint: data && data.needs.blocked ? t('overview.needs.perRecord', { amount: money.format(Math.round(data.needs.blockedAmount / data.needs.blocked)) }) : '', to: '/records?status=blocked' },
  ].map((item) => ({ ...item, value: item.money !== undefined ? money.format(item.money) : item.value !== undefined ? num.format(item.value) : '' }));

  const month = [
    { key: 'created', label: t('overview.month.created'), value: data ? num.format(data.month.created.value) : '', change: data ? change(data.month.created.value, data.month.created.previous, num, vs) : PENDING },
    { key: 'closed', label: t('overview.month.closed'), value: data ? num.format(data.month.closed.value) : '', change: data ? change(data.month.closed.value, data.month.closed.previous, num, vs) : PENDING },
    { key: 'closedAmount', label: t('overview.month.closedAmount'), value: data ? money.format(data.month.closedAmount) : '', hint: t('overview.month.closedHint') },
    { key: 'open', label: t('overview.month.openAmount'), value: data ? money.format(data.month.openAmount) : '', hint: data ? t('overview.month.openHint', { formatted: num.format(data.month.openCount) }) : '' },
    { key: 'avg', label: t('overview.month.avgAmount'), value: data ? money.format(data.month.avgAmount) : '', hint: t('overview.month.avgHint') },
    { key: 'age', label: t('overview.month.avgOpenAge'), value: data ? days(data.month.avgOpenAgeDays) : '', hint: t('overview.month.ageHint') },
  ];

  return (
    <div className="flex flex-col gap-2">
      {overview.isError ? <ErrorAlert error={overview.error} /> : null}

      <div className="grid grid-cols-1 gap-2 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <SectionCard title={t('overview.needs.title')} aside={data ? <bdi className="text-xs text-muted-foreground">{t('overview.asOf', { date: data.asOf })}</bdi> : null}>
          <MetricGrid count={needs.length} label={t('overview.needs.title')} className="flex-1 auto-rows-fr xl:grid-cols-2">
            {needs.map((item) => (
              <KpiTile key={item.key} label={item.label} value={item.value} hint={item.hint} tone={item.tone} to={item.to} loading={loading} />
            ))}
          </MetricGrid>
        </SectionCard>

        <SectionCard title={t('overview.month.title')}>
          <MetricGrid count={month.length} label={t('overview.month.title')} className="flex-1 auto-rows-fr xl:grid-cols-3">
            {month.map((item) => (
              <KpiTile key={item.key} label={item.label} value={item.value} change={item.change} hint={item.hint} loading={loading} />
            ))}
          </MetricGrid>
        </SectionCard>
      </div>

      {data ? (
        <Suspense fallback={<ChartsSkeleton />}>
          <OverviewCharts data={data} />
        </Suspense>
      ) : (
        <ChartsSkeleton />
      )}

      <div className="grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <SectionCard title={t('overview.recent.title')} aside={<Link to="/records" className="text-xs font-medium text-primary-text hover:underline">{t('overview.viewAll')}</Link>}>
          <ul className="flex flex-col">
            {(data?.recent ?? Array.from({ length: 4 }, () => null)).map((row, i) => (
              <li key={row?.id ?? i} className="flex h-10 items-center gap-2 border-b border-border text-sm last:border-b-0">
                {row ? (
                  <>
                    <span className="min-w-0 flex-1 truncate font-medium text-strong">{row.name}</span>
                    <span className="hidden w-20 truncate text-muted-foreground sm:block">{row.owner}</span>
                    <bdi className="w-24 text-muted-foreground">{row.createdAt}</bdi>
                    <bdi dir="ltr" className="w-24 text-end tabular-nums text-strong">{money.format(row.amount)}</bdi>
                  </>
                ) : (
                  <SkeletonLine className="w-full" lineClassName="w-full" />
                )}
              </li>
            ))}
          </ul>
        </SectionCard>

        <SectionCard title={t('overview.owners.title')}>
          <ul className="flex flex-col">
            {(data?.byOwner ?? Array.from({ length: 4 }, () => null)).map((row, i) => (
              <li key={row?.owner ?? i} className="flex h-10 items-center gap-2 border-b border-border text-sm last:border-b-0">
                {row ? (
                  <>
                    <span className="min-w-0 flex-1 truncate font-medium text-strong">{row.owner}</span>
                    <span className="text-xs text-muted-foreground">{t('overview.owners.open', { count: row.open, formatted: num.format(row.open) })}</span>
                  </>
                ) : (
                  <SkeletonLine className="w-full" lineClassName="w-full" />
                )}
              </li>
            ))}
          </ul>
        </SectionCard>
      </div>
    </div>
  );
}

function ChartsSkeleton() {
  return (
    <MetricGrid count={3} kind="card">
      {Array.from({ length: 3 }, (_, i) => (
        <ChartCardSkeleton key={i} />
      ))}
    </MetricGrid>
  );
}
