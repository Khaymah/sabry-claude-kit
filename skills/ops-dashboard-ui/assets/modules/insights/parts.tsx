import type { ReactNode } from 'react';
import { CountUp } from '@/components/ops';
import { KpiTile, MetricGrid, SectionCard, type KpiTileProps } from '@/components/page';
import { formatNumber } from '@/lib/formatDate';
import { cn } from '@/lib/utils';

export type Tile = Omit<KpiTileProps, 'value'> & { value: number; format?: (n: number) => string };

export function Tiles({ label, items }: { label: string; items: Tile[] }) {
  return (
    <MetricGrid strip={items.length === 3 || items.length === 5} count={items.length} label={label}>
      {items.map(({ value, format, ...item }) => <KpiTile key={item.label} {...item} value={<CountUp value={value} format={format} />} />)}
    </MetricGrid>
  );
}

export function Panel({ title, sub, children, className }: { title: string; sub?: string; children: ReactNode; className?: string }) {
  return <SectionCard title={title} aside={sub ? <span className="text-xs text-muted-foreground max-md:w-full md:text-end">{sub}</span> : undefined} className={cn('dashboard-lit', className)}>{children}</SectionCard>;
}

export interface RankRow { id: string; label: string; note?: string; share: number; mine?: boolean; onClick?: () => void }

export function RankList({ rows, empty }: { rows: RankRow[]; empty: string }) {
  if (!rows.length) return <p className="m-0 py-3 text-center text-sm text-muted-foreground">{empty}</p>;
  return (
    <ol className="scroll-mobile m-0 flex max-h-72 list-none flex-col gap-0.5 overflow-y-auto p-0" tabIndex={0}>
      {rows.map((row, i) => (
        <li key={row.id}>
          <button type="button" disabled={!row.onClick} onClick={row.onClick} className={cn('grid min-h-10 w-full grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-lg px-1.5 py-1 text-start text-sm enabled:hover:bg-accent', row.mine && 'bg-muted font-semibold')}>
            <bdi className={cn('text-center tabular-nums', i < 3 ? 'font-semibold text-primary-text' : 'text-muted-foreground')}>{i + 1}</bdi>
            <span className="flex min-w-0 items-baseline gap-1.5"><span className="truncate text-strong">{row.label}</span>{row.note ? <span className="shrink-0 text-xs text-muted-foreground">{row.note}</span> : null}</span>
            <bdi className="text-end tabular-nums text-strong">{formatNumber(row.share)}%</bdi>
            <span className="col-span-2 col-start-2 h-1.5 rounded-full bg-muted text-primary-text"><span className="bar-fill block h-1.5 rounded-full" style={{ width: `${Math.min(100, row.share)}%`, animationDelay: `${i * 45}ms` }} /></span>
          </button>
        </li>
      ))}
    </ol>
  );
}

export function Columns({ rows, unit, empty }: { rows: Array<{ id: string; label: string; value: number }>; unit: string; empty: string }) {
  const max = Math.max(...rows.map((r) => r.value), 0);
  if (!max) return <p className="m-0 py-3 text-center text-sm text-muted-foreground">{empty}</p>;
  const top = rows.findIndex((r) => r.value === max);
  return (
    <ul className="m-0 flex min-h-48 min-w-0 grow list-none items-stretch gap-0.5 p-0">
      {rows.map((r, i) => (
        <li key={r.id} tabIndex={0} aria-label={`${r.label}: ${formatNumber(r.value)} ${unit}`} title={`${r.label}: ${formatNumber(r.value)} ${unit}`} className="group flex min-w-0 flex-1 flex-col items-center gap-1 rounded-lg hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
          <span className="flex w-full flex-1 flex-col items-center justify-end gap-1 border-b border-border">
            <bdi className={cn('text-xs tabular-nums text-strong', i === top || rows.length <= 7 ? '' : 'invisible group-hover:visible group-focus-visible:visible')}>{formatNumber(r.value)}</bdi>
            <span className="w-full max-w-9 rounded-t-[4px] bg-chart-2" style={{ height: `${(r.value / max) * 82}%` }} />
          </span>
          <span aria-hidden className={cn('h-4 w-full overflow-hidden whitespace-nowrap text-center text-[11px] text-muted-foreground', rows.length > 7 && i % 2 && 'max-md:invisible')}>{r.label}</span>
        </li>
      ))}
    </ul>
  );
}
