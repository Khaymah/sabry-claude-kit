import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { Field, FIELD_CLASS, TEXTAREA_CLASS } from '@/components/page';
import { submit } from '@/lib/submit';
import { cn } from '@/lib/utils';
import { latest, saveDocument, useDocuments } from './store';

const drafts = new Map<string, { name: string; text: string }>();

export default function DocumentForm({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const old = useDocuments().find((each) => each.id === sheet.id) ?? null;
  const [form, setForm] = useState(() => drafts.get(sheet.id) ?? { name: old?.name ?? '', text: old ? latest(old).text : '' });
  useEffect(() => void drafts.set(sheet.id, form), [sheet.id, form]);
  const save = () => {
    saveDocument(old?.id ?? null, form.name.trim(), form.text);
    toast.success(t('documents.saved'));
    closeSheet(sheet.key);
    window.setTimeout(() => drafts.delete(sheet.id), 500);
  };
  return (
    <LayerSheet sheet={sheet} size="lg" expandable onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} disabled={!form.name.trim() || !form.text.trim()} />}>
      <div className="flex flex-col gap-3">
        <Field label={t('documents.name')}><input id="doc-name" maxLength={120} className={FIELD_CLASS} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label={t('documents.text')} hint={t('documents.textHint')}><textarea id="doc-text" dir="auto" rows={16} className={cn(TEXTAREA_CLASS, 'font-mono text-xs leading-5')} value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} /></Field>
      </div>
    </LayerSheet>
  );
}
