import { useCountUp } from '@/lib/motion';
import { cn } from '@/lib/utils';

export function CountUp({ value, format = (n) => String(Math.round(n)) }: { value: number; format?: (n: number) => string }) {
  return <>{format(useCountUp(value))}</>;
}

export interface BarRow {
  id: string;
  label: string;
  value: number;
  text?: string;
  onClick?: () => void;
}

export function Bars({ rows, tone = 'text-primary-text' }: { rows: BarRow[]; tone?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="flex flex-1 flex-col justify-around gap-1">
      {rows.map((row, i) => {
        const Tag = row.onClick ? 'button' : 'div';
        return (
          <Tag key={row.id} {...(row.onClick ? { type: 'button' as const, onClick: row.onClick } : {})} className={cn('grid min-h-8 grid-cols-[minmax(0,130px)_1fr_auto] items-center gap-2 rounded-lg px-1 text-start text-sm max-md:min-h-7 max-md:grid-cols-[minmax(0,128px)_1fr_auto] max-md:text-[13px]', row.onClick && 'hover:bg-accent')}>
            <span className="truncate text-foreground">{row.label}</span>
            <span className={cn('h-2 rounded-full bg-muted', tone)}><span className="bar-fill block h-2 rounded-full" style={{ width: `${(row.value / max) * 100}%`, animationDelay: `${i * 45}ms` }} /></span>
            <bdi className="min-w-8 text-end font-medium tabular-nums text-strong">{row.text ?? <CountUp value={row.value} />}</bdi>
          </Tag>
        );
      })}
    </div>
  );
}
