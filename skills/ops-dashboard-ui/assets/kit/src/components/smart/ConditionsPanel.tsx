import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { SearchFilter } from '@/components/filters';
import { FIELD_CLASS } from '@/components/page';
import { Button } from '@/components/ui/button';
import { formatNumber } from '@/lib/formatDate';
import { intlLocale } from '@/lib/intlLocale';
import { cn } from '@/lib/utils';
import { draftFor, operatorsOf, type ChoiceOption, type ColumnFilter, type Draft, type Operator } from './conditions';
import { foldText } from './foldText';

export interface ConditionColumn {
  id: string;
  label: string;
  kind: ColumnFilter<never>['kind'];
  options: ChoiceOption[];
}

function Choices({ options, value, onChange }: { options: ChoiceOption[]; value: string[]; onChange: (next: string[]) => void }) {
  const { t } = useTranslation();
  const [find, setFind] = useState('');
  const found = options.filter((o) => foldText(o.label).includes(foldText(find)));
  return (
    <div className="flex flex-col gap-1">
      <SearchFilter label={t('smart.findValue')} placeholder={t('smart.findValue')} value={find} onChange={setFind} delay={0} className="w-full flex-none max-md:[&>input]:h-10" />
      <div role="group" aria-label={t('smart.value')} className="flex flex-col">
        {found.map((o) => (
          <label key={o.value} className="flex min-h-8 shrink-0 max-md:min-h-10 cursor-pointer items-center gap-1.5 rounded-lg px-1.5 text-[13px] hover:bg-accent">
            <input type="checkbox" className="size-4 accent-primary" checked={value.includes(o.value)} onChange={(e) => onChange(e.target.checked ? [...value, o.value] : value.filter((x) => x !== o.value))} />
            <span className="min-w-0 flex-1 truncate">{o.label}</span>
            {o.count === undefined ? null : <bdi className="tabular-nums text-muted-foreground">{formatNumber(o.count)}</bdi>}
          </label>
        ))}
        {found.length ? null : <span className="px-1.5 py-1 text-xs text-muted-foreground">{t('smart.noValue')}</span>}
      </div>
    </div>
  );
}

function ValueFields({ column, draft, change }: { column: ConditionColumn; draft: Draft; change: (next: Partial<Draft>) => void }) {
  const { t } = useTranslation();
  if (draft.op === 'empty') return null;
  if (column.kind === 'choice') return <Choices options={column.options} value={draft.values} onChange={(values) => change({ values })} />;
  const counted = column.kind === 'number' || draft.op === 'last';
  const dated = column.kind === 'date' && !counted;
  const field = (edge: 'from' | 'to', label: string) => (
    <input
      type={dated ? 'date' : 'text'}
      lang={dated ? intlLocale() : undefined}
      inputMode={counted ? 'decimal' : undefined}
      dir={counted ? 'ltr' : undefined}
      aria-label={label}
      placeholder={label}
      value={draft[edge]}
      onChange={(e) => change({ [edge]: e.target.value })}
      className={cn(FIELD_CLASS, 'min-w-0 text-start rtl:text-right')}
    />
  );
  if (draft.op !== 'between') return field('from', draft.op === 'last' ? t('smart.days') : t('smart.value'));
  return <div className="grid grid-cols-2 gap-1">{field('from', t('filters.from'))}{field('to', t('filters.to'))}</div>;
}

export interface ConditionsPanelProps {
  columns: ConditionColumn[];
  draft: Draft[];
  onDraft: (next: Draft[]) => void;
  status: string;
  apply?: () => void;
  canApply: boolean;
  applying: boolean;
}

export function ConditionsPanel({ columns, draft, onDraft, status, apply, canApply, applying }: ConditionsPanelProps) {
  const { t } = useTranslation();
  const heading = useId();
  const [fresh, setFresh] = useState<number | null>(null);
  const add = useRef<HTMLButtonElement | null>(null);
  const change = (key: number, next: Partial<Draft>) => onDraft(draft.map((d) => (d.key === key ? { ...d, ...next } : d)));
  return (
    <section aria-labelledby={heading} data-conditions className="flex flex-col gap-1.5 border-border text-start not-first:border-t not-first:pt-1.5">
      <h3 id={heading} className="px-0.5 text-[13px] font-semibold text-strong">{t('smart.conditions')}</h3>
      {draft.map((d, i) => {
        const column = columns.find((c) => c.id === d.column)!;
        return (
          <div key={d.key} role="group" aria-label={t('smart.conditionN', { n: i + 1 })} className="flex flex-col gap-1 rounded-xl border border-border p-1.5">
            <div className="flex items-center gap-1">
              <select
                autoFocus={d.key === fresh}
                aria-label={t('smart.column')}
                value={d.column}
                onChange={(e) => change(d.key, draftFor(d.key, e.target.value, columns.find((c) => c.id === e.target.value)!.kind))}
                className={cn(FIELD_CLASS, 'min-w-0 flex-1')}
              >
                {columns.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
              <button type="button" aria-label={t('smart.removeCondition', { n: i + 1 })} title={t('smart.removeCondition', { n: i + 1 })} onClick={() => { onDraft(draft.filter((x) => x.key !== d.key)); add.current?.focus(); }} className="flex size-8 shrink-0 max-md:size-10 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-strong">
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <select aria-label={t('smart.relation')} value={d.op} onChange={(e) => change(d.key, { op: e.target.value as Operator })} className={FIELD_CLASS}>
              {operatorsOf(column.kind).map((op) => <option key={op} value={op}>{t(`smart.op.${op}`)}</option>)}
            </select>
            <ValueFields column={column} draft={d} change={(next) => change(d.key, next)} />
          </div>
        );
      })}
      <Button
        ref={add}
        variant="outline"
        size="sm"
        className="h-9 max-md:h-10"
        onClick={() => {
          const key = Math.max(0, ...draft.map((d) => d.key)) + 1;
          setFresh(key);
          onDraft([...draft, draftFor(key, columns[0]!.id, columns[0]!.kind)]);
        }}
      >
        <Plus aria-hidden />{t('smart.addCondition')}
      </Button>
      <div className={cn('sticky z-[1] flex flex-col gap-1.5', apply ? '-bottom-2 -mb-2 bg-popover pb-2 pt-1' : '-bottom-2.5 bg-card py-1')}>
        <p role="status" className="m-0 px-0.5 text-xs text-muted-foreground empty:sr-only">{status}</p>
        {apply && applying ? <Button size="sm" className="h-9 max-md:h-10" disabled={!canApply} onClick={apply}>{t('smart.apply')}</Button> : null}
      </div>
    </section>
  );
}
