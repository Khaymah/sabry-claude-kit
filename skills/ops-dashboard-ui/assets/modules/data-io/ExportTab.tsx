import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Save from 'lucide-react/dist/esm/icons/bookmark-plus.mjs';
import Download from 'lucide-react/dist/esm/icons/download.mjs';
import Layers from 'lucide-react/dist/esm/icons/layers.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import Zap from 'lucide-react/dist/esm/icons/zap.mjs';
import { openSheet } from '@/app/sheets';
import { StepRail } from '@/components/ops';
import { ChoiceChips, Field, FIELD_CLASS, SectionCard } from '@/components/page';
import { Button } from '@/components/ui/button';
import { intlLocale } from '@/lib/intlLocale';
import { newId } from '@/lib/store';
import { cn } from '@/lib/utils';
import { ColumnsStep } from './ColumnsStep';
import { FilterRow } from './FilterRow';
import { SETS, blankSpec, clearLoaded, runAndDownload, runSpec, setDraft, setOf, useIo, type Template } from './io';
import { LIST } from './look';
import { Preview } from './parts';
import { OPS, filterReady, reversed, type Filter, type Spec } from './spec';

type Kind = Template['kind'];
const FORMATS: Array<{ value: Spec['format']; label: string }> = [{ value: 'xlsx', label: 'Excel' }, { value: 'csv', label: 'CSV' }];

export function ExportTab() {
  const { t } = useTranslation();
  const { loaded } = useIo();
  const [kind, setKind] = useState<Kind | null>(null);
  const now = loaded?.kind ?? kind;
  const back = () => {
    clearLoaded();
    setKind(null);
  };
  if (!now) {
    const card = (value: Kind, Icon: typeof Zap) => (
      <button type="button" onClick={() => setKind(value)} className="flex flex-col items-start gap-2 rounded-[20px] border border-border bg-card p-4 text-start hover:border-primary-text/50 hover:bg-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30">
        <span className="flex size-10 items-center justify-center rounded-xl bg-primary-text/13 text-primary-text"><Icon className="size-5" aria-hidden /></span>
        <span className="text-base font-semibold text-strong">{t(`dataIo.${value}`)}</span>
        <span className="text-sm text-muted-foreground">{t(`dataIo.${value}Hint`)}</span>
      </button>
    );
    return <div className="grid gap-2.5 md:grid-cols-2">{card('quick', Zap)}{card('advanced', Layers)}</div>;
  }
  const View = now === 'quick' ? Quick : Advanced;
  return <View key={loaded?.at ?? 0} start={loaded?.spec} onBack={back} />;
}

function Actions({ spec, kind, count }: { spec: Spec; kind: Kind; count: number }) {
  const { t } = useTranslation();
  const keep = () => {
    setDraft({ spec, kind });
    openSheet('exportTemplate', 'new', t('dataIo.keep'));
  };
  return (
    <div className="flex flex-col gap-2 border-t border-row-line pt-2.5 md:flex-row md:items-center md:justify-between">
      <p role="status" className="m-0 text-[13px] text-muted-foreground"><b data-count={count} className="font-semibold text-strong">{t('dataIo.rows', { count })}</b> · {t('dataIo.recorded')}</p>
      <div className="grid grid-cols-2 gap-1.5 md:flex">
        <Button type="button" variant="outline" aria-haspopup="dialog" className="h-11 md:h-10" disabled={!spec.columns.length} onClick={keep}><Save aria-hidden />{t('dataIo.keep')}</Button>
        <Button type="button" className="h-11 md:h-10" disabled={!count || !spec.columns.length} onClick={() => runAndDownload(spec)}><Download aria-hidden />{t('dataIo.download')}</Button>
      </div>
    </div>
  );
}

function Quick({ start, onBack }: { start?: Spec; onBack: () => void }) {
  const { t } = useTranslation();
  const [spec, setSpec] = useState<Spec>(() => start ?? blankSpec(SETS[0]!));
  const set = setOf(spec) ?? SETS[0]!;
  const columns = set.columns.filter((c) => !c.groupKey);
  const period = spec.filters.find((f) => f.id === 'period');
  const from = period && period.op !== 'max' ? period.a : '';
  const to = period?.op === 'range' ? period.b : period?.op === 'max' ? period.a : '';
  const setPeriod = (a: string, b: string) => {
    const base = { id: 'period', col: set.date, list: [] };
    const next: Filter[] = a && b ? [{ ...base, op: 'range', a, b }] : a ? [{ ...base, op: 'min', a, b: '' }] : b ? [{ ...base, op: 'max', a: b, b: '' }] : [];
    setSpec({ ...spec, filters: [...spec.filters.filter((f) => f.id !== 'period'), ...next] });
  };
  const wrong = Boolean(from && to && from > to);
  const on = (id: string) => spec.columns.some((c) => c.id === id);
  const date = t(columns.find((c) => c.id === set.date)!.labelKey);
  return (
    <SectionCard title={t('dataIo.quick')} aside={<Button size="sm" variant="ghost" className="h-9" onClick={onBack}>{t('common.back')}</Button>}>
      <ChoiceChips label={t('dataIo.what')} value={set.id} onChange={(id) => setSpec({ ...blankSpec(SETS.find((x) => x.id === id)!), format: spec.format })} options={SETS.map((x) => ({ value: x.id, label: t(x.titleKey) }))} />
      <div className="grid grid-cols-2 gap-2 md:max-w-[420px]">
        <Field label={`${date} ${t('filters.from')}`}><input id="ex-from" type="date" className={FIELD_CLASS} value={from} onChange={(e) => setPeriod(e.target.value, to)} /></Field>
        <Field label={`${date} ${t('filters.to')}`}><input id="ex-to" type="date" className={FIELD_CLASS} value={to} onChange={(e) => setPeriod(from, e.target.value)} /></Field>
      </div>
      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="p-0 text-[13px] font-medium text-muted-foreground">{t('dataIo.columns')}</legend>
        <div className="grid grid-cols-2 gap-x-3 md:grid-cols-4">{columns.map((c) => <label key={c.id} className="flex min-h-10 cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0" checked={on(c.id)} onChange={(e) => setSpec({ ...spec, columns: columns.filter((x) => (x.id === c.id ? e.target.checked : on(x.id))).map((x) => spec.columns.find((y) => y.id === x.id) ?? { id: x.id }) })} />{t(c.labelKey)}</label>)}</div>
      </fieldset>
      <ChoiceChips<Spec['format']> label={t('dataIo.format')} value={spec.format} onChange={(format) => setSpec({ ...spec, format })} options={FORMATS} />
      {wrong ? <p role="alert" className="m-0 text-sm text-danger-text">{t('dataIo.reversed')}</p> : null}
      <Actions spec={spec} kind="quick" count={wrong ? 0 : runSpec(spec).rows.length} />
    </SectionCard>
  );
}

function Advanced({ start, onBack }: { start?: Spec; onBack: () => void }) {
  const { t } = useTranslation();
  const [spec, setSpec] = useState<Spec>(() => start ?? blankSpec(SETS[0]!));
  const [step, setStep] = useState(start ? 3 : 0);
  const set = setOf(spec) ?? SETS[0]!;
  const kindOf = (f: Filter) => set.columns.find((c) => c.id === f.col)?.kind ?? 'text';
  const filters = spec.filters.filter((f) => set.columns.some((c) => c.id === f.col));
  const choicesOf = (id: string) => [...new Set(set.rows().map((row) => String(set.columns.find((c) => c.id === id)!.of(row) ?? '')).filter(Boolean))].sort((a, b) => a.localeCompare(b, intlLocale()));
  const ready = filters.filter((f) => filterReady(f, kindOf(f))).length;
  const result = step === 3 ? runSpec(spec) : null;
  const first = set.columns[0]!;
  const blocked = (step === 1 && (!spec.columns.length || spec.columns.some((c) => c.label?.trim() === ''))) || (step === 2 && filters.some((f) => reversed(f, kindOf(f))));
  return (
    <div className="flex flex-col gap-2.5">
      <SectionCard title={t('dataIo.advanced')} aside={<Button size="sm" variant="ghost" className="h-9" onClick={onBack}>{t('common.back')}</Button>}><StepRail label={t('dataIo.stepsLabel')} steps={['what', 'columns', 'filters', 'review'].map((x) => t(`dataIo.${x}`))} at={step} onGo={setStep} /></SectionCard>
      {step === 0 ? (
        <div className="grid gap-2 md:grid-cols-2">
          {SETS.map((x) => <button key={x.id} type="button" aria-pressed={x.id === set.id} onClick={() => { if (x.id !== set.id) setSpec({ ...blankSpec(x), format: spec.format }); }} className={cn('flex flex-col items-start rounded-2xl border p-3 text-start', x.id === set.id ? 'border-primary-text bg-primary-text/7' : 'border-border bg-card hover:bg-accent')}><span className="font-semibold text-strong">{t(x.titleKey)}</span><span className="text-[13px] text-muted-foreground">{t(x.whatKey)}</span><span className="mt-1 text-xs text-muted-foreground">{t('dataIo.rows', { count: x.rows().length })}</span></button>)}
        </div>
      ) : null}
      {step === 1 ? <ColumnsStep set={set} picked={spec.columns} onChange={(columns) => setSpec({ ...spec, columns })} /> : null}
      {step === 2 ? (
        <SectionCard title={t('dataIo.filters')} aside={<Button size="sm" variant="outline" className="h-9" disabled={filters.length >= 8} onClick={() => setSpec({ ...spec, filters: [...filters, { id: newId('f'), col: first.id, op: OPS[first.kind ?? 'text'][0]!, a: '', b: '', list: [] }] })}><Plus aria-hidden />{t('dataIo.filter')}</Button>}>
          <p className="m-0 text-sm text-muted-foreground">{t(filters.length ? 'dataIo.allMatch' : 'dataIo.noFilters')}</p>
          <ul className={LIST}>{filters.map((f) => <FilterRow key={f.id} filter={f} columns={set.columns} choices={f.op === 'in' ? choicesOf(f.col) : []} onChange={(next) => setSpec({ ...spec, filters: filters.map((x) => (x.id === f.id ? next : x)) })} onDrop={() => setSpec({ ...spec, filters: filters.filter((x) => x.id !== f.id) })} />)}</ul>
        </SectionCard>
      ) : null}
      {result ? (
        <SectionCard title={`${t(set.titleKey)} · ${t('dataIo.columnCount', { count: spec.columns.length })} · ${t('dataIo.filterCount', { count: ready })}`}>
          {result.rows.length ? <Preview label={t('dataIo.firstRows', { n: 5 })} head={result.head} rows={result.rows.slice(0, 5)} /> : <p role="status" className="m-0 text-sm text-warning-text">{t('dataIo.nothing')}</p>}
          {result.rows.length > 5 ? <p className="m-0 text-[13px] text-muted-foreground">{t('dataIo.firstRows', { n: 5 })}</p> : null}
          <ChoiceChips<Spec['format']> label={t('dataIo.format')} value={spec.format} onChange={(format) => setSpec({ ...spec, format })} options={FORMATS} />
          <Actions spec={{ ...spec, filters }} kind="advanced" count={result.rows.length} />
        </SectionCard>
      ) : null}
      <div className="flex justify-between gap-2">
        <Button variant="outline" className="h-11 md:h-10" disabled={step === 0} onClick={() => setStep(step - 1)}>{t('dataIo.previous')}</Button>
        {step < 3 ? <Button className="h-11 min-w-28 md:h-10" disabled={blocked} onClick={() => setStep(step + 1)}>{t('dataIo.next')}</Button> : null}
      </div>
    </div>
  );
}
