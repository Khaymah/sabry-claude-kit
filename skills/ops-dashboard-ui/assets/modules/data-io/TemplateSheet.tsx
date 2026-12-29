import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { Field, FIELD_CLASS } from '@/components/page';
import { Switch } from '@/components/ui/switch';
import { submit } from '@/lib/submit';
import { addTemplate, editTemplate, seesOwn, useIo } from './io';

export default function TemplateSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const field = useId();
  const { templates, draft: waiting } = useIo();
  const saved = templates.find((x) => x.id === sheet.id);
  const [draft] = useState(() => saved ?? waiting);
  const [name, setName] = useState(saved?.name ?? '');
  const [note, setNote] = useState(saved?.note ?? '');
  const [shared, setShared] = useState(saved?.shared ?? false);
  const twin = templates.some((x) => x.id !== sheet.id && seesOwn(x.by, x.shared) && x.name === name.trim());
  if (!draft) return null;
  const save = () => {
    const input = { name: name.trim(), note: note.trim(), shared };
    if (saved) editTemplate(saved.id, input);
    else addTemplate({ ...input, kind: draft.kind, spec: draft.spec });
    toast.success(t('dataIo.templateSaved', { name: input.name }));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" description={`${t('dataIo.columnCount', { count: draft.spec.columns.length })} · ${t('dataIo.filterCount', { count: draft.spec.filters.length })}`} onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} disabled={name.trim().length < 2 || twin} />}>
      <div className="flex flex-col gap-3">
        <Field label={t('dataIo.templateName')} hint={twin ? t('dataIo.templateTwin') : undefined}><input id="tp-name" maxLength={50} aria-invalid={twin || undefined} className={FIELD_CLASS} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label={t('dataIo.note')}><input id="tp-note" maxLength={100} className={FIELD_CLASS} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        <label htmlFor={field} className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border px-3 py-2.5 text-sm"><span><span className="block text-strong">{t('dataIo.shared')}</span><span className="text-[13px] text-muted-foreground">{t('dataIo.sharedHint')}</span></span><Switch id={field} checked={shared} onCheckedChange={setShared} /></label>
      </div>
    </LayerSheet>
  );
}
