import { useTranslation } from 'react-i18next';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { MetricGrid, SectionCard } from '@/components/page';
import { intlLocale } from '@/lib/intlLocale';
import type { Overview } from './mockApi';

const HEIGHT = 190;
const TOOLTIP = { contentStyle: { background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 10, fontSize: 12, padding: '6px 8px' } };
const AXIS = { tick: { fill: 'var(--muted-foreground)', fontSize: 11 }, axisLine: { stroke: 'var(--border)' }, tickLine: false };

export default function OverviewCharts({ data }: { data: Overview }) {
  const { t, i18n } = useTranslation();
  const rtl = i18n.dir() === 'rtl';
  const compact = new Intl.NumberFormat(intlLocale(), { notation: 'compact' });
  const y = { ...AXIS, tick: { ...AXIS.tick, textAnchor: 'end' as const }, orientation: rtl ? ('right' as const) : ('left' as const), width: rtl ? 56 : 40, tickFormatter: (v: number) => compact.format(v) };
  const grid = <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />;

  return (
    <MetricGrid count={3} kind="card">
      <SectionCard className="dashboard-lit" title={t('overview.charts.created')}>
        <ResponsiveContainer width="100%" height={HEIGHT}>
          <AreaChart data={data.weekly} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
            {grid}
            <XAxis dataKey="week" reversed={rtl} {...AXIS} />
            <YAxis {...y} allowDecimals={false} />
            <Tooltip {...TOOLTIP} />
            <Area type="monotone" dataKey="created" name={t('overview.charts.createdSeries')} stroke="var(--chart-1)" fill="var(--chart-1)" fillOpacity={0.18} strokeWidth={2} dot={false} isAnimationActive={false} />
          </AreaChart>
        </ResponsiveContainer>
      </SectionCard>
      <SectionCard className="dashboard-lit" title={t('overview.charts.amount')}>
        <ResponsiveContainer width="100%" height={HEIGHT}>
          <LineChart data={data.weekly} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
            {grid}
            <XAxis dataKey="week" reversed={rtl} {...AXIS} />
            <YAxis {...y} />
            <Tooltip {...TOOLTIP} />
            <Line type="monotone" dataKey="amount" name={t('overview.charts.amountSeries')} stroke="var(--chart-2)" strokeWidth={2} dot={false} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </SectionCard>
      <SectionCard className="dashboard-lit" title={t('overview.charts.byOwner')}>
        <ResponsiveContainer width="100%" height={HEIGHT}>
          <BarChart data={data.byOwner} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
            {grid}
            <XAxis dataKey="owner" reversed={rtl} {...AXIS} />
            <YAxis {...y} />
            <Tooltip {...TOOLTIP} cursor={{ fill: 'var(--accent)' }} />
            <Bar dataKey="amount" name={t('overview.charts.amountSeries')} fill="var(--chart-1)" radius={[3, 3, 0, 0]} maxBarSize={28} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </SectionCard>
    </MetricGrid>
  );
}
