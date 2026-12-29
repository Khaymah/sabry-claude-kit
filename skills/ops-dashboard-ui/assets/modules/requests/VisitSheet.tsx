import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { ChoiceChips, Field, FIELD_CLASS, TEXTAREA_CLASS } from '@/components/page';
import { submit } from '@/lib/submit';
import { findRequest, patchRequest } from './store';

type Mode = 'set' | 'done' | 'missed';
const pad = (n: number) => String(n).padStart(2, '0');
const localStamp = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`; };

export default function VisitSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const [id, mode] = sheet.id.split(':') as [string, Mode];
  const [opened] = useState(() => Date.now());
  const [at, setAt] = useState(() => localStamp(opened + 86_400_000));
  const [note, setNote] = useState('');
  const [next, setNext] = useState<'quote' | 'again' | 'cancel'>(mode === 'done' ? 'quote' : 'again');
  const row = findRequest(id);
  if (!row) return null;
  const plans = mode === 'set' || next === 'again';
  const when = new Date(at).getTime();
  const past = plans && !(when > opened);
  const save = () => {
    const key = mode === 'set' ? 'visitSet' : mode === 'done' ? 'visitDone' : 'visitMissed';
    patchRequest(id, plans ? { stage: 'visit', due: when } : next === 'cancel' ? { stage: 'cancelled', due: null } : { due: opened + 86_400_000, stage: 'contacted' }, key, note.trim());
    toast.success(t('requests.saved'));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" description={row.name} onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} disabled={past} />}>
      <div className="flex flex-col gap-3">
        {mode === 'set' ? null : <ChoiceChips label={t('requests.whatNext')} value={next} onChange={setNext} options={(mode === 'done' ? (['quote', 'again'] as const) : (['again', 'cancel'] as const)).map((value) => ({ value, label: t(`requests.nextStep.${value}`) }))} />}
        {plans ? <Field label={t('requests.visitTime')} hint={past ? t('requests.wrong.past') : undefined}><input id="vs-at" type="datetime-local" aria-invalid={past ? true : undefined} className={FIELD_CLASS} value={at} onChange={(e) => setAt(e.target.value)} /></Field> : null}
        <Field label={t('requests.noteOptional')}><textarea id="vs-note" rows={3} maxLength={500} className={TEXTAREA_CLASS} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </LayerSheet>
  );
}
