import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import CircleCheck from 'lucide-react/dist/esm/icons/circle-check.mjs';
import type { ImportTarget } from '@/app/datasets';
import { StatusBadge, StatusChips, StepRail } from '@/components/ops';
import { ChoiceChips, Field, FIELD_CLASS, FilePick, SectionCard } from '@/components/page';
import { Button } from '@/components/ui/button';
import { downloadTable } from '@/lib/download';
import { formatNumber } from '@/lib/formatDate';
import { cn } from '@/lib/utils';
import { TARGETS, addJob, addMap, editJob, seesOwn, useIo, type Outcome } from './io';
import { LIST, ROW } from './look';
import { Choice, Preview, ProgressLine } from './parts';
import { guessMap, mapByNames, readTable, type ImportRow } from './readFile';

const MAX_BYTES = 5_000_000;
const MAX_ROWS = 5_000;
const CHUNK = 25;
type Show = 'all' | 'good' | 'twin' | 'bad';
type Report = Array<[number, string, string]>;
interface Loaded { name: string; size: number; head: string[]; body: string[][] }

function reviewRows(target: ImportTarget, body: string[][], map: Record<string, number>, twice: string): ImportRow[] {
  const seen = new Set<string>();
  return body.map((cells, i) => {
    const values = Object.fromEntries(target.fields.filter((f) => f.id in map).map((f) => [f.id, cells[map[f.id]!] ?? '']));
    const problems = target.check(values);
    const key = target.keyOf(values);
    if (!problems.length && seen.has(key)) problems.push(twice);
    if (key) seen.add(key);
    const twin = problems.length ? null : target.twinOf(values);
    return { line: i + 2, values, problems, twin, action: twin ? 'skip' : 'add' };
  });
}

export function ImportTab({ onJobs }: { onJobs: () => void }) {
  const { t } = useTranslation();
  const { maps } = useIo();
  const [targetId, setTargetId] = useState(TARGETS[0]!.id);
  const target = TARGETS.find((x) => x.id === targetId)!;
  const [step, setStep] = useState(0);
  const [file, setFile] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState('');
  const [map, setMap] = useState<Record<string, number>>({});
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [show, setShow] = useState<Show>('all');
  const [place, setPlace] = useState(target.places?.[0]?.id ?? '');
  const [keepAs, setKeepAs] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<(Outcome & { report: Report }) | null>(null);
  const templates = maps.filter((m) => m.target === target.id && seesOwn(m.by));
  const fields = target.fields.map((f) => ({ ...f, label: t(f.labelKey) }));

  const take = (name: string, size: number, table: string[][]) => {
    const [head, ...body] = table;
    if (!head || !body.length) return setProblem(t('dataIo.bad.empty'));
    if (body.length > MAX_ROWS) return setProblem(t('dataIo.bad.rows', { max: formatNumber(MAX_ROWS) }));
    const known = templates.find((m) => Object.values(m.names).every((n) => head.includes(n)));
    setProblem('');
    setFile({ name, size, head, body });
    setMap(known ? mapByNames(head, known.names) : guessMap(head, fields));
    if (known) toast.success(t('dataIo.templateUsed', { name: known.name }));
  };
  const pick = async (picked: File | undefined) => {
    setFile(null);
    if (!picked) return;
    if (!/\.(xlsx|csv|txt)$/i.test(picked.name)) return setProblem(t('dataIo.bad.type'));
    if (picked.size > MAX_BYTES) return setProblem(t('dataIo.bad.size'));
    try {
      take(picked.name, picked.size, await readTable(picked));
    } catch {
      setProblem(t('dataIo.bad.read'));
    }
  };
  const sampleRows = () => take(`${t('dataIo.sampleFile')}.xlsx`, 9_200, [fields.map((f) => f.label), target.sample, ['Bassem Halim', '٠١١٢٣٤٥٦٧٨٩', 'Giza', 'Painting', '4,500', 'Website'], ['Cyrine Fathy', '0100', '', '', '', ''], ['', '01055667788', '', '', '', ''], ['Emad Zaki', '+966501234567', '', '', 'abc', ''], target.sample]);
  const missing = fields.filter((f) => f.required && !(f.id in map));
  const good = rows.filter((r) => !r.problems.length && !r.twin);
  const twins = rows.filter((r) => r.twin);
  const bad = rows.filter((r) => r.problems.length);
  const again = twins.filter((r) => r.action === 'again').length;
  const going = good.length + again;
  const listed = { all: rows, good, twin: twins, bad }[show];

  const run = () => {
    const work = rows.filter((r) => !r.problems.length && r.action !== 'skip');
    const job = addJob({ type: 'import', title: t(target.titleKey), file: file!.name, rows: rows.length, size: file!.size, status: 'working', progress: 0 });
    if (keepAs.trim()) addMap({ name: keepAs.trim(), target: target.id, names: Object.fromEntries(Object.entries(map).map(([f, i]) => [f, file!.head[i]!])) });
    const failed: Report = [];
    setProgress(0);
    const next = (at: number) => {
      work.slice(at, at + CHUNK).forEach((row, i) => {
        try {
          target.save(row.values, { again: row.action === 'again', place, index: at + i });
        } catch {
          failed.push([row.line, row.values.name ?? '', t('dataIo.notSaved')]);
        }
      });
      const done = Math.min(work.length, at + CHUNK);
      const share = work.length ? Math.round((done / work.length) * 100) : 100;
      setProgress(share);
      if (done < work.length) {
        editJob(job, { progress: share });
        window.setTimeout(() => next(done), 40);
        return;
      }
      const report: Report = [...rows.filter((r) => r.problems.length || r.action === 'skip').map((r): Report[number] => [r.line, r.values.name ?? '', r.problems.join(' · ') || t('dataIo.known', { name: r.twin })]), ...failed].sort((a, b) => a[0] - b[0]).slice(0, 1_000);
      const outcome = { added: Math.max(0, good.length - failed.length), again, skipped: twins.length - again, bad: bad.length + failed.length };
      editJob(job, { status: 'done', progress: 100, result: outcome, report });
      setResult({ ...outcome, report });
      setProgress(null);
      setStep(3);
    };
    window.setTimeout(() => next(0), 60);
  };
  const restart = () => {
    setStep(0);
    setFile(null);
    setMap({});
    setRows([]);
    setResult(null);
    setKeepAs('');
  };
  const setAll = (action: 'skip' | 'again') => setRows(rows.map((r) => (r.twin ? { ...r, action } : r)));

  return (
    <div className="flex flex-col gap-2.5">
      <SectionCard title={t('dataIo.importOf', { name: t(target.titleKey) })}><StepRail label={t('dataIo.stepsLabel')} steps={['file', 'columns', 'review', 'finish'].map((x) => t(`dataIo.${x}`))} at={step} onGo={(i) => { if (step !== 3 && progress === null) setStep(i); }} /></SectionCard>
      {step === 0 ? (
        <SectionCard title={t('dataIo.chooseFile')}>
          {TARGETS.length > 1 ? <ChoiceChips label={t('dataIo.importWhat')} value={target.id} onChange={(id) => { setTargetId(id); setPlace(TARGETS.find((x) => x.id === id)!.places?.[0]?.id ?? ''); setFile(null); setProblem(''); }} options={TARGETS.map((x) => ({ value: x.id, label: t(x.titleKey) }))} /> : null}
          <Field label={t('dataIo.fileLabel')} hint={t('dataIo.fileHint')}><FilePick id="im-file" name={file?.name} accept=".xlsx,.csv,.txt" onPick={(f) => void pick(f)} /></Field>
          {problem ? <p role="alert" className="m-0 rounded-xl bg-danger-soft px-3 py-2.5 text-sm text-danger-text">{problem}</p> : null}
          {file ? <p role="status" className="m-0 text-sm text-success-text">{t('dataIo.readDone')} {t('dataIo.rows', { count: file.body.length })} · {t('dataIo.columnCount', { count: file.head.length })}</p> : null}
          <div className="flex flex-wrap gap-1.5"><Button size="sm" variant="outline" className="h-9" onClick={() => downloadTable(t('dataIo.sampleFile'), fields.map((f) => f.label), [target.sample])}>{t('dataIo.getSample')}</Button><Button size="sm" variant="outline" className="h-9" onClick={sampleRows}>{t('dataIo.trySample')}</Button></div>
        </SectionCard>
      ) : null}
      {step === 0 && target.places ? (
        <SectionCard title={t('dataIo.whereTo')}><div className="grid gap-1.5 md:grid-cols-2" role="radiogroup" aria-label={t('dataIo.whereTo')}>{target.places.map((p) => <Choice key={p.id} name="im-place" on={place === p.id} title={t(p.titleKey)} hint={t(p.hintKey)} onPick={() => setPlace(p.id)} />)}</div></SectionCard>
      ) : null}
      {step === 1 && file ? (
        <SectionCard title={t('dataIo.matchTitle')}>
          {templates.length ? <Field label={t('dataIo.useTemplate')}><select id="im-map" className={FIELD_CLASS} value="" onChange={(e) => { const m = templates.find((x) => x.id === e.target.value); if (m) setMap(mapByNames(file.head, m.names)); }}><option value="">{t('dataIo.pickTemplate')}</option>{templates.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field> : null}
          <ul className={LIST}>
            {fields.map((f) => {
              const at = map[f.id];
              return (
                <li key={f.id} className={cn(ROW, 'max-md:flex-col max-md:items-stretch max-md:gap-1')}>
                  <label htmlFor={`map-${f.id}`} className="w-40 shrink-0 font-medium text-strong">{f.label}{f.required ? <span className="text-danger-text"> *</span> : null}</label>
                  <select id={`map-${f.id}`} aria-invalid={(f.required && at === undefined) || undefined} className={cn(FIELD_CLASS, 'min-w-0 md:flex-1')} value={at ?? ''} onChange={(e) => setMap(Object.fromEntries([...Object.entries(map).filter(([k, v]) => k !== f.id && String(v) !== e.target.value), ...(e.target.value === '' ? [] : [[f.id, Number(e.target.value)] as const])]))}>
                    <option value="">{t(f.required ? 'dataIo.pickColumn' : 'dataIo.notInFile')}</option>
                    {file.head.map((h, i) => <option key={i} value={i}>{h || `${t('dataIo.column')} ${i + 1}`}</option>)}
                  </select>
                  <span className="text-[13px] text-muted-foreground md:w-44 md:truncate">{at === undefined ? '' : <>{t('dataIo.example')} <bdi>{file.body.find((r) => r[at])?.[at] ?? '—'}</bdi></>}</span>
                </li>
              );
            })}
          </ul>
          {missing.length ? <p role="alert" className="m-0 text-sm text-danger-text">{t('dataIo.mustPick')} {missing.map((f) => f.label).join(' · ')}</p> : null}
          <Preview label={t('dataIo.firstRows', { n: 3 })} head={file.head} rows={file.body.slice(0, 3)} />
          <Field label={t('dataIo.keepMap')} hint={t('dataIo.keepMapHint')}><input id="im-keep" maxLength={40} className={FIELD_CLASS} value={keepAs} onChange={(e) => setKeepAs(e.target.value)} /></Field>
        </SectionCard>
      ) : null}
      {step === 2 ? (
        <SectionCard title={t('dataIo.checkFirst')}>
          <StatusChips<Show> label={t('dataIo.rowsLabel')} value={show} onChange={setShow} chips={[{ value: 'all', label: t('dataIo.all'), count: rows.length }, { value: 'good', label: t('dataIo.ready'), count: good.length }, { value: 'twin', label: t('dataIo.registered'), count: twins.length }, { value: 'bad', label: t('dataIo.withErrors'), count: bad.length }]} />
          {twins.length ? <div className="flex flex-wrap items-center gap-1.5 text-sm" data-wrap><span className="text-muted-foreground">{t('dataIo.allRegistered')}</span><Button size="sm" variant="outline" className="h-9" onClick={() => setAll('skip')}>{t('dataIo.skip')}</Button><Button size="sm" variant="outline" className="h-9" onClick={() => setAll('again')}>{t(target.againKey)}</Button></div> : null}
          <ul className={cn(LIST, 'max-h-[50dvh] overflow-y-auto')}>
            {listed.slice(0, 200).map((r) => (
              <li key={r.line} data-row className={cn(ROW, 'max-md:flex-wrap')}>
                <bdi className="w-8 shrink-0 text-xs tabular-nums text-muted-foreground">{r.line}</bdi>
                <span className="min-w-0 flex-1"><span className="block font-medium text-strong">{r.values.name || '—'}</span><span className="block text-[13px] text-muted-foreground"><bdi>{r.values[target.fields[1]?.id ?? ''] || '—'}</bdi></span></span>
                {r.problems.length ? <span className="text-[13px] text-danger-text max-md:basis-full">{r.problems.join(' · ')}</span>
                  : r.twin ? <span className="flex items-center gap-2 max-md:basis-full"><span className="min-w-0 flex-1 text-[13px] text-warning-text">{t('dataIo.known', { name: r.twin })}</span><select aria-label={t('dataIo.decision', { n: r.line })} className={cn(FIELD_CLASS, 'h-9 w-auto shrink-0 md:h-9')} value={r.action} onChange={(e) => setRows(rows.map((x) => (x.line === r.line ? { ...x, action: e.target.value as ImportRow['action'] } : x)))}><option value="skip">{t('dataIo.skip')}</option><option value="again">{t(target.againKey)}</option></select></span>
                    : <StatusBadge tone="success">{t('dataIo.ready')}</StatusBadge>}
              </li>
            ))}
          </ul>
          {listed.length > 200 ? <p className="m-0 text-[13px] text-muted-foreground">{t('dataIo.first200', { total: listed.length })}</p> : null}
          {progress === null ? null : <ProgressLine value={progress} />}
        </SectionCard>
      ) : null}
      {step === 3 && result ? (
        <SectionCard title={t('dataIo.importDone')}>
          <p className="m-0 flex items-center gap-2 text-base font-medium text-success-text"><CircleCheck className="size-5" aria-hidden /><span data-added={result.added}>{t('dataIo.result.added', { count: result.added })}</span></p>
          <p className="m-0 text-sm text-muted-foreground">{(['again', 'skipped', 'bad'] as const).filter((k) => result[k]).map((k) => t(`dataIo.result.${k}`, { count: result[k] })).join(' · ') || t('dataIo.everyRow')}</p>
          <div className="grid gap-1.5 md:flex">
            {result.report.length ? <Button variant="outline" className="h-11 md:h-10" onClick={() => downloadTable(t('dataIo.reportName'), [t('dataIo.line'), t('people.name'), t('dataIo.reason')], result.report)}>{t('dataIo.downloadLeft')}</Button> : null}
            <Button variant="outline" className="h-11 md:h-10" onClick={onJobs}>{t('dataIo.tab.jobs')}</Button>
            <Button className="h-11 md:h-10" onClick={restart}>{t('dataIo.another')}</Button>
          </div>
        </SectionCard>
      ) : null}
      {step < 3 ? (
        <div className="flex justify-between gap-2">
          <Button variant="outline" className="h-11 md:h-10" disabled={step === 0 || progress !== null} onClick={() => setStep(step - 1)}>{t('dataIo.previous')}</Button>
          {step === 0 ? <Button className="h-11 min-w-28 md:h-10" disabled={!file} onClick={() => setStep(1)}>{t('dataIo.next')}</Button> : null}
          {step === 1 ? <Button className="h-11 min-w-28 md:h-10" disabled={missing.length > 0} onClick={() => { setRows(reviewRows(target, file!.body, map, t('dataIo.twice'))); setShow('all'); setStep(2); }}>{t('dataIo.toReview')}</Button> : null}
          {step === 2 ? <Button className="h-11 min-w-28 md:h-10" disabled={!going || progress !== null} onClick={run}>{progress === null ? t('dataIo.importNow', { count: going }) : t('dataIo.importing', { n: progress })}</Button> : null}
        </div>
      ) : null}
    </div>
  );
}
