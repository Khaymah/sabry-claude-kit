import { useTranslation } from 'react-i18next';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import type { DataSet } from '@/app/datasets';
import { FIELD_CLASS } from '@/components/page';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { OPS, arity, reversed, type Filter, type Op } from './spec';

export function FilterRow({ filter: f, columns, choices, onChange, onDrop }: { filter: Filter; columns: DataSet['columns']; choices: string[]; onChange: (next: Filter) => void; onDrop: () => void }) {
  const { t } = useTranslation();
  const column = columns.find((c) => c.id === f.col)!;
  const label = t(column.labelKey);
  const kind = column.kind ?? 'text';
  const type = kind === 'date' && f.op !== 'last' ? 'date' : kind === 'text' ? 'text' : 'number';
  const clear = { a: '', b: '', list: [] };
  const input = (value: string, key: 'a' | 'b', name: string) => <input type={type} aria-label={name} aria-invalid={reversed(f, kind) || undefined} className={cn(FIELD_CLASS, 'min-w-0 flex-1')} value={value} onChange={(e) => onChange({ ...f, [key]: e.target.value })} />;
  return (
    <li className="flex flex-col gap-2 rounded-xl border border-border p-2.5">
      <div className="flex items-center gap-1.5">
        <select aria-label={t('dataIo.column')} className={cn(FIELD_CLASS, 'min-w-0 flex-1')} value={f.col} onChange={(e) => { const next = columns.find((c) => c.id === e.target.value)!; onChange({ ...f, ...clear, col: next.id, op: OPS[next.kind ?? 'text'][0]! }); }}>{columns.map((c) => <option key={c.id} value={c.id}>{t(c.labelKey)}</option>)}</select>
        <select aria-label={t('dataIo.condition')} className={cn(FIELD_CLASS, 'w-[132px] shrink-0')} value={f.op} onChange={(e) => onChange({ ...f, ...clear, op: e.target.value as Op })}>{OPS[kind].map((op) => <option key={op} value={op}>{t(`dataIo.op.${op}`)}</option>)}</select>
        <Button type="button" variant="ghost" size="sm" className="size-9 shrink-0 p-0" aria-label={t('dataIo.dropFilter', { label })} onClick={onDrop}><X aria-hidden /></Button>
      </div>
      {f.op === 'in' ? (
        <div role="group" aria-label={label} className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto" data-wrap>
          {choices.map((c) => {
            const on = f.list.includes(c);
            return <button key={c} type="button" aria-pressed={on} onClick={() => onChange({ ...f, list: on ? f.list.filter((x) => x !== c) : [...f.list, c] })} className={cn('min-h-8 rounded-lg border px-2.5 text-[13px]', on ? 'border-primary-text bg-primary-text/13 font-medium text-primary-text' : 'border-input text-foreground hover:bg-accent')}>{c}</button>;
          })}
          {choices.length ? null : <span className="text-[13px] text-muted-foreground">{t('dataIo.noChoices')}</span>}
        </div>
      ) : arity(f.op) === 2 ? <div className="flex items-center gap-1.5">{input(f.a, 'a', `${label} ${t('filters.from')}`)}<span className="text-[13px] text-muted-foreground">{t('filters.to')}</span>{input(f.b, 'b', `${label} ${t('filters.to')}`)}</div>
        : arity(f.op) === 1 ? <div className="flex">{input(f.a, 'a', label)}</div> : null}
      {reversed(f, kind) ? <p role="alert" className="m-0 text-xs text-danger-text">{t('dataIo.reversed')}</p> : null}
    </li>
  );
}
