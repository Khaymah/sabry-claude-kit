import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { closeSheet, openSheet, type OpenSheet } from '@/app/sheets';
import { Block } from '@/components/ops';
import { ChoiceChips, Field, FIELD_CLASS, MultiChips } from '@/components/page';
import { submit } from '@/lib/submit';
import { createRequest, findRequest, patchRequest, useRequests, type RequestInput } from './store';
import { CHANNELS, CITIES, PRIORITIES, SERVICES } from './types';

const digits = (value: string) => value.replace(/\D/g, '');

export default function RequestFormSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const rows = useRequests();
  const saved = findRequest(sheet.id);
  const [form, setForm] = useState<RequestInput>(() => (saved ? { name: saved.name, phone: saved.phone, channel: saved.channel, city: saved.city, services: saved.services, priority: saved.priority, budget: saved.budget, deposit: saved.deposit } : { name: '', phone: '', channel: 'phone', city: CITIES[0]!, services: [], priority: 'normal', budget: null, deposit: null }));
  const [tried, setTried] = useState(false);
  const put = (change: Partial<RequestInput>) => setForm({ ...form, ...change });
  const twin = digits(form.phone).length > 7 ? rows.find((r) => r.id !== saved?.id && digits(r.phone) === digits(form.phone)) : undefined;
  const wrong = { name: form.name.trim().length < 2, phone: digits(form.phone).length < 8, services: !form.services.length, deposit: form.deposit !== null && form.budget !== null && form.deposit > form.budget };
  const bad = (key: keyof typeof wrong) => (tried && wrong[key] ? t(`requests.wrong.${key}`) : undefined);
  const save = () => {
    setTried(true);
    if (Object.values(wrong).some(Boolean)) return;
    const input = { ...form, name: form.name.trim(), phone: form.phone.trim() };
    if (saved) patchRequest(saved.id, input, 'edited');
    const row = saved ?? createRequest(input);
    toast.success(t(saved ? 'requests.saved' : 'requests.createdToast', { name: input.name }));
    closeSheet(sheet.key);
    if (!saved) openSheet('request', row.id, input.name);
  };
  const amount = (key: 'budget' | 'deposit') => (
    <Field label={t(`requests.${key}`)} hint={key === 'deposit' ? bad('deposit') : undefined}>
      <input id={`rq-${key}`} type="number" min={0} inputMode="numeric" dir="ltr" aria-invalid={key === 'deposit' && bad('deposit') ? true : undefined} className={FIELD_CLASS} value={form[key] ?? ''} onChange={(e) => put({ [key]: e.target.value === '' ? null : Math.max(0, Number(e.target.value)) })} />
    </Field>
  );
  return (
    <LayerSheet sheet={sheet} size="md" description={saved?.name} onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} label={saved ? undefined : t('requests.create')} />}>
      <div className="flex flex-col gap-2.5">
        <Block title={t('requests.customer')}>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field label={t('people.name')} hint={bad('name')}><input id="rq-name" maxLength={80} aria-invalid={bad('name') ? true : undefined} className={FIELD_CLASS} value={form.name} onChange={(e) => put({ name: e.target.value })} /></Field>
            <Field label={t('people.phone')} hint={bad('phone')}><input id="rq-phone" dir="ltr" inputMode="tel" maxLength={24} aria-invalid={bad('phone') ? true : undefined} className={FIELD_CLASS} value={form.phone} onChange={(e) => put({ phone: e.target.value })} /></Field>
          </div>
          {twin ? <p role="status" className="m-0 rounded-lg bg-warning-soft px-2.5 py-2 text-sm text-warning-text">{t('requests.twin', { name: twin.name })} <button type="button" className="min-h-6 underline underline-offset-4" onClick={() => openSheet('request', twin.id, twin.name)}>{t('requests.open')}</button></p> : null}
          <Field label={t('requests.channelTitle')}><select id="rq-channel" className={FIELD_CLASS} value={form.channel} onChange={(e) => put({ channel: e.target.value as RequestInput['channel'] })}>{CHANNELS.map((x) => <option key={x} value={x}>{t(`requests.channel.${x}`)}</option>)}</select></Field>
        </Block>
        <Block title={t('requests.needs')}>
          <MultiChips label={t('requests.serviceTitle')} value={form.services} onChange={(services) => put({ services })} options={SERVICES.map((value) => ({ value, label: t(`requests.service.${value}`) }))} />
          {bad('services') ? <p role="alert" className="m-0 text-xs text-danger-text">{bad('services')}</p> : null}
          <ChoiceChips label={t('requests.priorityTitle')} value={form.priority} onChange={(priority) => put({ priority })} options={PRIORITIES.map((value) => ({ value, label: t(`requests.priority.${value}`) }))} />
          <Field label={t('requests.cityTitle')}><select id="rq-city" className={FIELD_CLASS} value={form.city} onChange={(e) => put({ city: e.target.value })}>{CITIES.map((x) => <option key={x} value={x}>{t(`requests.city.${x}`)}</option>)}</select></Field>
          <div className="grid grid-cols-2 gap-2.5">{amount('budget')}{amount('deposit')}</div>
        </Block>
      </div>
    </LayerSheet>
  );
}
