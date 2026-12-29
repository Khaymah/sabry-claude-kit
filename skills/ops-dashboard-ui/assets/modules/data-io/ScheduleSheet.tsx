import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { me } from '@/app/directory';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { ChoiceChips, Field, FIELD_CLASS } from '@/components/page';
import { submit } from '@/lib/submit';
import { addSchedule, seesOwn, useIo } from './io';
import type { Every } from './spec';

export default function ScheduleSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const usable = useIo().templates.filter((x) => seesOwn(x.by, x.shared));
  const [id, setId] = useState(usable.some((x) => x.id === sheet.id) ? sheet.id : usable[0]?.id ?? '');
  const [every, setEvery] = useState<Every>('week');
  const [time, setTime] = useState('08:00');
  const [to, setTo] = useState(me().email);
  const list = [...new Set(to.toLowerCase().split(/[\s,،;]+/).filter(Boolean))];
  const bad = list.find((x) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
  const template = usable.find((x) => x.id === id);
  const save = () => {
    addSchedule({ title: template!.name, spec: template!.spec, every, time, to: list });
    toast.success(t('dataIo.scheduleSaved'));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} disabled={!template || !time || !list.length || Boolean(bad)} />}>
      <div className="flex flex-col gap-3">
        {usable.length ? <Field label={t('dataIo.template')}><select id="sc-tpl" className={FIELD_CLASS} value={id} onChange={(e) => setId(e.target.value)}>{usable.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field> : <p role="status" className="m-0 rounded-xl bg-warning-soft px-3 py-2.5 text-sm text-warning-text">{t('dataIo.templateFirst')}</p>}
        <ChoiceChips<Every> label={t('dataIo.repeat')} value={every} onChange={setEvery} options={(['day', 'week', 'month'] as Every[]).map((value) => ({ value, label: t(`dataIo.every.${value}`) }))} />
        <Field label={t('dataIo.hour')}><input id="sc-time" type="time" className={FIELD_CLASS} value={time} onChange={(e) => setTime(e.target.value)} /></Field>
        <Field label={t('dataIo.sendTo')} hint={bad ? t('dataIo.badEmail', { email: bad }) : t('dataIo.manyEmails')}><input id="sc-to" dir="ltr" autoCapitalize="none" aria-invalid={bad ? true : undefined} className={FIELD_CLASS} value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
    </LayerSheet>
  );
}
