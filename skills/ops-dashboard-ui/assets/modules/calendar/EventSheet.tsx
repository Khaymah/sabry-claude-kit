import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { ChoiceChips, Field, FIELD_CLASS } from '@/components/page';
import { Button } from '@/components/ui/button';
import { submit } from '@/lib/submit';
import { inputDate, inputTime } from './days';
import { dropEvent, saveEvent, useMyEvents, type CalendarEvent } from './store';

export default function EventSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const [mode, day] = sheet.id.split(':') as [string, string | undefined];
  const saved = useMyEvents().find((e) => e.id === mode);
  const [kind, setKind] = useState<CalendarEvent['kind']>(saved?.kind ?? (mode === 'meeting' ? 'meeting' : 'reminder'));
  const [text, setText] = useState(saved?.text ?? '');
  const [date, setDate] = useState(() => (saved ? inputDate(saved.at) : day ?? inputDate(Date.now())));
  const [time, setTime] = useState(saved && !saved.allDay ? inputTime(saved.at) : '');
  const [place, setPlace] = useState(saved?.place ?? '');
  const needsTime = kind === 'meeting' && !time;
  const save = () => {
    saveEvent(saved?.id ?? null, { kind, text: text.trim(), at: new Date(`${date}T${time || '00:00'}`).getTime(), allDay: !time, place: place.trim() || undefined });
    toast.success(t('calendar.saved'));
    closeSheet(sheet.key);
  };
  const remove = () => {
    const undo = dropEvent(saved!.id);
    toast(t('calendar.deleted'), { action: { label: t('common.undo'), onClick: undo } });
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" onSubmit={submit(save)} footer={<>{saved ? <Button type="button" variant="destructive" className="me-auto" onClick={remove}>{t('common.delete')}</Button> : null}<SheetFooter sheet={sheet} disabled={!text.trim() || !date || needsTime} /></>}>
      <div className="flex flex-col gap-3">
        <ChoiceChips label={t('calendar.kind')} value={kind} onChange={setKind} options={(['reminder', 'meeting'] as const).map((value) => ({ value, label: t(`calendar.${value}`) }))} />
        <Field label={t(kind === 'meeting' ? 'calendar.with' : 'calendar.what')}><input id="ev-text" maxLength={120} className={FIELD_CLASS} value={text} onChange={(e) => setText(e.target.value)} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label={t('calendar.day')}><input id="ev-date" type="date" className={FIELD_CLASS} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label={t(kind === 'meeting' ? 'calendar.time' : 'calendar.timeOptional')}><input id="ev-time" type="time" className={FIELD_CLASS} value={time} onChange={(e) => setTime(e.target.value)} /></Field>
        </div>
        {kind === 'meeting' ? <Field label={t('calendar.place')}><input id="ev-place" maxLength={120} className={FIELD_CLASS} value={place} onChange={(e) => setPlace(e.target.value)} /></Field> : null}
      </div>
    </LayerSheet>
  );
}
