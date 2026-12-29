import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { LayerSheet } from '@/app/LayerSheet';
import { useDirectory } from '@/app/directory';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { Block } from '@/components/ops';
import { Field, FIELD_CLASS, TEXTAREA_CLASS } from '@/components/page';
import { PageTabs } from '@/components/shared';
import { SortList } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { newId } from '@/lib/store';
import { cn } from '@/lib/utils';
import { RuleView } from './RuleView';
import { saveRule, useRules } from './store';
import { hasContent, type RuleBlock, type RuleInput } from './versions';

type Kind = RuleBlock['kind'];
const KINDS: Kind[] = ['text', 'list', 'table', 'note'];
const drafts = new Map<string, RuleInput>();
const SMALL = 'flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-danger-text disabled:opacity-30';

function blank(kind: Kind): RuleBlock {
  const id = newId('b');
  if (kind === 'list') return { id, kind, items: [''] };
  if (kind === 'table') return { id, kind, head: ['', ''], rows: [['', '']] };
  return { id, kind, text: '' };
}

function BlockEditor({ block, onChange }: { block: RuleBlock; onChange: (next: RuleBlock) => void }) {
  const { t } = useTranslation();
  const { values } = useRules();
  const insert = (value: string, name: string) => `${value}${value && !value.endsWith(' ') ? ' ' : ''}{${name}}`;
  const picker = (add: (name: string) => void) => (
    <select aria-label={t('rules.addValue')} title={t('rules.addValueHint')} value="" onChange={(e) => add(e.target.value)} className="h-9 max-w-[240px] self-start rounded-lg border border-input bg-muted px-2 text-[13px] text-muted-foreground">
      <option value="">{t('rules.addValue')}</option>
      {Object.entries(values).map(([name, value]) => <option key={name} value={name}>{name} ({value})</option>)}
    </select>
  );
  if (block.kind === 'list') {
    const items = block.items!;
    const put = (next: string[]) => onChange({ ...block, items: next });
    return (
      <div className="flex flex-col gap-1.5">
        {items.map((x, i) => (
          <div key={i} className="flex items-center gap-1">
            <input aria-label={t('rules.point', { n: i + 1 })} className={FIELD_CLASS} value={x} onChange={(e) => put(items.map((y, k) => (k === i ? e.target.value : y)))} />
            <button type="button" aria-label={t('rules.dropPoint', { n: i + 1 })} disabled={items.length === 1} onClick={() => put(items.filter((_, k) => k !== i))} className={SMALL}><X className="size-4" aria-hidden /></button>
          </div>
        ))}
        <div className="flex flex-wrap gap-1.5"><Button type="button" size="sm" variant="outline" className="h-9" onClick={() => put([...items, ''])}>{t('rules.addPoint')}</Button>{picker((name) => put(items.map((x, i) => (i === items.length - 1 ? insert(x, name) : x))))}</div>
      </div>
    );
  }
  if (block.kind === 'table') {
    const head = block.head!;
    const rows = block.rows!;
    return (
      <div className="flex flex-col gap-1.5">
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-1" style={{ minWidth: head.length * 120 }}>
            <thead><tr>{head.map((h, c) => <th key={c} className="p-0"><input aria-label={t('rules.column', { n: c + 1 })} placeholder={t('rules.column', { n: c + 1 })} className={cn(FIELD_CLASS, 'font-medium')} value={h} onChange={(e) => onChange({ ...block, head: head.map((x, k) => (k === c ? e.target.value : x)) })} /></th>)}<td /></tr></thead>
            <tbody>{rows.map((r, i) => (
              <tr key={i}>
                {r.map((cell, c) => <td key={c} className="p-0"><input aria-label={t('rules.cell', { row: i + 1, column: c + 1 })} className={FIELD_CLASS} value={cell} onChange={(e) => onChange({ ...block, rows: rows.map((x, k) => (k === i ? x.map((y, m) => (m === c ? e.target.value : y)) : x)) })} /></td>)}
                <td className="w-9 p-0"><button type="button" aria-label={t('rules.dropRow', { n: i + 1 })} disabled={rows.length === 1} onClick={() => onChange({ ...block, rows: rows.filter((_, k) => k !== i) })} className={SMALL}><X className="size-4" aria-hidden /></button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" className="h-9" onClick={() => onChange({ ...block, rows: [...rows, head.map(() => '')] })}>{t('rules.addRow')}</Button>
          <Button type="button" size="sm" variant="outline" className="h-9" disabled={head.length >= 5} onClick={() => onChange({ ...block, head: [...head, ''], rows: rows.map((r) => [...r, '']) })}>{t('rules.addColumn')}</Button>
          <Button type="button" size="sm" variant="ghost" className="h-9" disabled={head.length <= 2} onClick={() => onChange({ ...block, head: head.slice(0, -1), rows: rows.map((r) => r.slice(0, -1)) })}>{t('rules.dropColumn')}</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <textarea aria-label={t(`rules.kind.${block.kind}`)} rows={block.kind === 'text' ? 4 : 2} className={TEXTAREA_CLASS} value={block.text} onChange={(e) => onChange({ ...block, text: e.target.value })} />
      {picker((name) => onChange({ ...block, text: insert(block.text ?? '', name) }))}
    </div>
  );
}

export default function RuleSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const old = useRules().rules.find((r) => r.id === sheet.id) ?? null;
  const [form, setForm] = useState<RuleInput>(() => drafts.get(sheet.id) ?? (old ? { title: old.title, depts: old.depts, blocks: old.blocks, ack: old.ack } : { title: '', depts: [], blocks: [blank('text')], ack: true }));
  const [tab, setTab] = useState<'edit' | 'view'>('edit');
  const [note, setNote] = useState('');
  const [again, setAgain] = useState(true);
  useEffect(() => { drafts.set(sheet.id, form); }, [sheet.id, form]);
  const ok = Boolean(form.title.trim()) && form.blocks.some(hasContent);
  const done = () => {
    closeSheet(sheet.key);
    window.setTimeout(() => drafts.delete(sheet.id), 500);
  };
  const save = (publish: boolean) => {
    saveRule(old?.id ?? null, { ...form, title: form.title.trim(), blocks: form.blocks.filter(hasContent) }, publish, note.trim(), again);
    toast.success(t(publish ? 'rules.published' : 'rules.savedDraft'));
    done();
  };
  const published = old?.state === 'live';
  const chip = (label: string, on: boolean, click: () => void) => <button key={label} type="button" aria-pressed={on} onClick={click} className={cn('min-h-9 rounded-full border px-3 text-[13px]', on ? 'border-primary-text bg-primary-text/12 text-primary-text' : 'border-input text-muted-foreground hover:text-strong')}>{label}</button>;
  return (
    <LayerSheet
      sheet={sheet}
      size="lg"
      expandable
      tabs={<PageTabs<'edit' | 'view'> label={t('rules.title')} active={tab} onSelect={setTab} tabs={[{ id: 'edit', label: t('common.edit') }, { id: 'view', label: t('rules.preview') }]} />}
      footer={<><Button type="button" variant="outline" onClick={done}>{t('common.cancel')}</Button>{published ? null : <Button type="button" variant="outline" disabled={!ok} onClick={() => save(false)}>{t('rules.saveDraft')}</Button>}<Button type="button" disabled={!ok} onClick={() => save(true)}>{t(published ? 'rules.publishEdit' : 'rules.publish')}</Button></>}
    >
      {tab === 'view' ? <div className="tab-enter flex flex-col gap-3"><h3 className="m-0 text-xl font-semibold text-strong">{form.title || t('rules.untitled')}</h3><RuleView blocks={form.blocks.filter(hasContent)} /></div> : (
        <div className="flex flex-col gap-3">
          <Field label={t('rules.name')}><input id="rl-title" maxLength={120} className={FIELD_CLASS} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] text-muted-foreground">{t('rules.forWhom')}</span>
            <div role="group" aria-label={t('rules.forWhom')} className="flex flex-wrap gap-1.5" data-wrap>
              {chip(t('rules.everyone'), !form.depts.length, () => setForm({ ...form, depts: [] }))}
              {[...new Set(people.map((p) => p.dept))].map((d) => chip(d, form.depts.includes(d), () => setForm({ ...form, depts: form.depts.includes(d) ? form.depts.filter((x) => x !== d) : [...form.depts, d] })))}
            </div>
          </div>
          <SortList<RuleBlock> items={form.blocks} keyOf={(b) => b.id} labelOf={(b) => t(`rules.kind.${b.kind}`)} onOrder={(blocks) => setForm({ ...form, blocks })} itemClassName="rounded-xl border border-border p-1.5">
            {(b) => (
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex items-center justify-between text-[13px] text-muted-foreground">{t(`rules.kind.${b.kind}`)}<button type="button" aria-label={t('rules.dropPart', { part: t(`rules.kind.${b.kind}`) })} onClick={() => setForm({ ...form, blocks: form.blocks.filter((x) => x.id !== b.id) })} className={SMALL}><X className="size-4" aria-hidden /></button></div>
                <BlockEditor block={b} onChange={(next) => setForm({ ...form, blocks: form.blocks.map((x) => (x.id === b.id ? next : x)) })} />
              </div>
            )}
          </SortList>
          <div role="group" aria-label={t('rules.addPart')} className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] text-muted-foreground">{t('rules.addPart')}</span>
            {KINDS.map((k) => <Button key={k} type="button" size="sm" variant="outline" className="h-9" onClick={() => setForm({ ...form, blocks: [...form.blocks, blank(k)] })}>{t(`rules.kind.${k}`)}</Button>)}
          </div>
          <Block>
            <label className="flex min-h-9 items-center justify-between gap-2 text-sm">{t('rules.mustAgree')}<Switch checked={form.ack} onCheckedChange={(ack) => setForm({ ...form, ack })} /></label>
            {published && form.ack ? <label className="flex min-h-9 items-center justify-between gap-2 text-sm">{t('rules.askAgain')}<Switch checked={again} onCheckedChange={setAgain} /></label> : null}
          </Block>
          {published ? <Field label={t('rules.whatChanged')}><input id="rl-note" maxLength={120} className={FIELD_CLASS} value={note} onChange={(e) => setNote(e.target.value)} /></Field> : null}
        </div>
      )}
    </LayerSheet>
  );
}
