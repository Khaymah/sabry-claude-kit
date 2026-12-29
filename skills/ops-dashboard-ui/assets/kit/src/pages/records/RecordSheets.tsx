import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { DetailRow, DetailRows, PhoneLinks, StatusBadge, StatusHelp, Timeline, type StateSet } from '@/components/ops';
import { ChoiceChips, Field, FIELD_CLASS, SectionCard } from '@/components/page';
import { PageTabs, getErrorMessage } from '@/components/shared';
import { Sheet } from '@/components/sheet';
import { Button } from '@/components/ui/button';
import { formatDate } from '@/lib/formatDate';
import { intlLocale } from '@/lib/intlLocale';
import { usePreferences } from '@/preferences';
import { RECORD_OWNERS, RECORD_STATUSES, createRecord, saveRecord, type RecordRow, type RecordStatus } from './mockApi';
import { STATUS_TONE } from './status';

type Tab = 'details' | 'log';

export interface RecordDetailSheetProps {
  row: RecordRow | null;
  states: StateSet;
  onClose: () => void;
  onEdit: (row: RecordRow) => void;
  onDelete: (row: RecordRow) => void;
}

export function RecordDetailSheet({ row: current, states, onClose, onEdit, onDelete }: RecordDetailSheetProps) {
  const { t } = useTranslation();
  const prefs = usePreferences();
  const [tab, setTab] = useState<Tab>('details');
  const [last, setLast] = useState(current);
  if (current && current !== last) {
    setLast(current);
    if (current.id !== last?.id) setTab('details');
  }
  const row = current ?? last;
  const long = prefs.profile === 'long';
  const money = new Intl.NumberFormat(intlLocale(), { style: 'currency', currency: 'EGP', maximumFractionDigits: 0 });
  if (!row) return null;
  const details = (
    <DetailRows>
      <DetailRow label={t('records.table.phone')}><PhoneLinks phone={row.phone} /></DetailRow>
      <DetailRow label={t('records.table.owner')}>{row.owner}</DetailRow>
      <DetailRow label={t('records.table.amount')}><bdi dir="ltr">{money.format(row.amount)}</bdi></DetailRow>
      <DetailRow label={t('records.table.created')}><bdi>{formatDate(row.createdAt)}</bdi></DetailRow>
    </DetailRows>
  );
  const log = (
    <Timeline
      items={[
        { key: 'created', label: t('records.timeline.created'), at: formatDate(row.createdAt) },
        { key: 'assigned', label: t('records.timeline.assigned', { owner: row.owner }) },
        { key: 'status', label: t(`records.status.${row.status}`) },
      ]}
    />
  );
  return (
    <Sheet
      open={current !== null}
      onClose={onClose}
      size={prefs.width as 'md' | 'lg' | 'xl'}
      title={row.name}
      description={<bdi dir="ltr">#{row.id}</bdi>}
      headerContent={<div className="mt-1.5 flex items-center gap-1"><StatusBadge tone={STATUS_TONE[row.status]}>{t(`records.status.${row.status}`)}</StatusBadge><StatusHelp of={[states]} current={{ [states.id]: t(`records.status.${row.status}`) }} /></div>}
      tabs={long ? null : <PageTabs<Tab> label={t('records.title')} active={tab} onSelect={setTab} tabs={[{ id: 'details', label: t('records.tabs.details') }, { id: 'log', label: t('records.tabs.log') }]} />}
      footer={
        <>
          <Button variant="destructive" onClick={() => onDelete(row)}>{t('common.delete')}</Button>
          <Button aria-haspopup="dialog" onClick={() => onEdit(row)}>{t('common.edit')}</Button>
        </>
      }
    >
      {long ? (
        <div className="flex flex-col gap-2.5">
          <SectionCard title={t('records.tabs.details')}>{details}</SectionCard>
          <SectionCard title={t('records.tabs.log')}>{log}</SectionCard>
        </div>
      ) : (
        <div key={tab} className="tab-enter">{tab === 'details' ? details : log}</div>
      )}
    </Sheet>
  );
}

export function RecordFormSheet({ row, open, onClose, onSaved }: { row: RecordRow | null; open: boolean; onClose: () => void; onSaved: (row: RecordRow) => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [name, setName] = useState(row?.name ?? '');
  const [phone, setPhone] = useState(row?.phone ?? '');
  const [amount, setAmount] = useState(row ? String(row.amount) : '');
  const [owner, setOwner] = useState(row?.owner ?? RECORD_OWNERS[0]!);
  const [status, setStatus] = useState<RecordStatus>(row?.status ?? 'new');
  const [errors, setErrors] = useState<{ name?: string; amount?: string }>({});
  const save = useMutation({
    mutationFn: () => {
      const input = { name: name.trim(), phone: phone.trim(), owner, status, amount: Number(amount) || 0 };
      return row ? saveRecord({ ...input, id: row.id }) : createRecord(input);
    },
    onSuccess: async (saved) => {
      toast.success(t('records.saved'));
      await queryClient.invalidateQueries({ queryKey: ['records'] });
      onSaved(saved);
      onClose();
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = {
      name: name.trim() ? undefined : t('records.errors.nameRequired'),
      amount: amount && !(Number(amount) >= 0) ? t('records.errors.amount') : undefined,
    };
    setErrors(found);
    if (!found.name && !found.amount) save.mutate();
  };
  return (
    <Sheet
      open={open}
      onClose={onClose}
      size="sm"
      title={t(row ? 'records.editTitle' : 'records.create')}
      description={row?.name}
      onSubmit={submit}
      dismissible={!save.isPending}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={save.isPending}>{t('common.save')}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5">
        <Field label={t('records.table.name')} hint={errors.name}>
          <input className={FIELD_CLASS} value={name} onChange={(event) => setName(event.target.value)} aria-invalid={errors.name ? true : undefined} />
        </Field>
        <Field label={t('records.table.phone')}>
          <input className={FIELD_CLASS} dir="ltr" inputMode="tel" value={phone} onChange={(event) => setPhone(event.target.value)} />
        </Field>
        <Field label={t('records.table.amount')} hint={errors.amount}>
          <input className={FIELD_CLASS} dir="ltr" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} aria-invalid={errors.amount ? true : undefined} />
        </Field>
        <Field label={t('records.table.owner')}>
          <select className={FIELD_CLASS} value={owner} onChange={(event) => setOwner(event.target.value)}>
            {RECORD_OWNERS.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </Field>
        <ChoiceChips
          label={t('records.table.status')}
          value={status}
          onChange={setStatus}
          options={RECORD_STATUSES.map((value) => ({ value, label: t(`records.status.${value}`) }))}
        />
      </div>
    </Sheet>
  );
}
