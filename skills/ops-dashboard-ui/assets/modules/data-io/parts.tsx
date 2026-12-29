import { useTranslation } from 'react-i18next';
import type { Cell } from '@/lib/csv';
import { formatDate, formatNumber } from '@/lib/formatDate';
import { cn } from '@/lib/utils';

const show = (value: Cell) => (value === null || value === undefined || value === '' ? '—' : value instanceof Date ? formatDate(value) : typeof value === 'number' ? formatNumber(value) : value);

export function Preview({ head, rows, label }: { head: string[]; rows: Cell[][]; label: string }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="overflow-x-auto rounded-xl border border-border">
      <table className="w-max min-w-full border-collapse text-[13px]">
        <thead><tr className="bg-muted text-muted-foreground">{head.map((h, i) => <th key={`${h}-${i}`} className="whitespace-nowrap px-2.5 py-1.5 text-start font-medium">{h || '—'}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-row-line">{r.map((c, k) => <td key={k} className="max-w-[320px] whitespace-nowrap px-2.5 py-1.5 text-foreground"><bdi>{show(c)}</bdi></td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

export function Choice({ name, on, title, hint, onPick }: { name: string; on: boolean; title: string; hint: string; onPick: () => void }) {
  return (
    <label className={cn('flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-sm', on ? 'border-primary-text bg-primary-text/7' : 'border-border hover:bg-accent')}>
      <input type="radio" name={name} className="mt-1 size-4 shrink-0" checked={on} onChange={onPick} />
      <span className="min-w-0 flex-1"><span className="block font-medium text-strong">{title}</span><span className="block text-[13px] text-muted-foreground">{hint}</span></span>
    </label>
  );
}

export function ProgressLine({ value }: { value: number }) {
  const { t } = useTranslation();
  return <div role="progressbar" aria-label={t('dataIo.importing', { n: value })} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100} className="h-2 overflow-hidden rounded-full bg-muted"><span className="block h-full rounded-full bg-primary transition-[width]" style={{ width: `${value}%` }} /></div>;
}
