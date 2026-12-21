import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Sheet } from '@/components/sheet';
import { Button } from '@/components/ui/button';
import { ChoiceChips, Field, FIELD_CLASS } from '@/components/page';
import { DetailRow, DetailRows, PhoneLinks, StatusBadge, Timeline } from '@/components/ops';
import { getErrorMessage } from '@/components/shared';
import { intlLocale } from '@/lib/intlLocale';
import { RECORD_OWNERS, RECORD_STATUSES, saveRecord, type RecordRow, type RecordStatus } from './mockApi';
import { STATUS_TONE } from './status';

export function RecordDetailSheet({ row, onClose, onDelete }: { row: RecordRow | null; onClose: () => void; onDelete: (row: RecordRow) => void }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const money = new Intl.NumberFormat(intlLocale(), { style: 'currency', currency: 'EGP', maximumFractionDigits: 0 });
  return (
    <>
      <Sheet
        open={row !== null}
        onClose={onClose}
        size="md"
        title={row?.name ?? ''}
        description={row ? <bdi dir="ltr">#{row.id}</bdi> : undefined}
        headerContent={row ? <div className="mt-1.5"><StatusBadge tone={STATUS_TONE[row.status]}>{t(`records.status.${row.status}`)}</StatusBadge></div> : null}
        footer={
          row ? (
            <>
              <Button variant="destructive" onClick={() => onDelete(row)}>{t('common.delete')}</Button>
              <Button onClick={() => setEditing(true)}>{t('common.edit')}</Button>
            </>
          ) : null
        }
      >
        {row ? (
          <div className="flex flex-col gap-3">
            <DetailRows>
              <DetailRow label={t('records.table.phone')}><PhoneLinks phone={row.phone} /></DetailRow>
              <DetailRow label={t('records.table.owner')}>{row.owner}</DetailRow>
              <DetailRow label={t('records.table.amount')}><bdi dir="ltr">{money.format(row.amount)}</bdi></DetailRow>
              <DetailRow label={t('records.table.created')}><bdi>{row.createdAt}</bdi></DetailRow>
            </DetailRows>
            <Timeline
              items={[
                { key: 'created', label: t('records.timeline.created'), at: row.createdAt },
                { key: 'assigned', label: t('records.timeline.assigned', { owner: row.owner }) },
                { key: 'status', label: t(`records.status.${row.status}`) },
              ]}
            />
          </div>
        ) : null}
      </Sheet>
      {row ? <RecordEditSheet key={row.id} row={row} open={editing} onClose={() => setEditing(false)} /> : null}
    </>
  );
}

function RecordEditSheet({ row, open, onClose }: { row: RecordRow; open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [name, setName] = useState(row.name);
  const [owner, setOwner] = useState(row.owner);
  const [status, setStatus] = useState<RecordStatus>(row.status);
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => saveRecord({ id: row.id, name: name.trim(), owner, status }),
    onSuccess: async () => {
      toast.success(t('records.saved'));
      await queryClient.invalidateQueries({ queryKey: ['records'] });
      onClose();
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      setError(t('records.errors.nameRequired'));
      return;
    }
    setError(null);
    save.mutate();
  };
  return (
    <Sheet
      open={open}
      onClose={onClose}
      size="sm"
      title={t('records.editTitle')}
      description={row.name}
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
        <Field label={t('records.table.name')}>
          <input className={FIELD_CLASS} value={name} onChange={(event) => setName(event.target.value)} aria-invalid={error ? true : undefined} />
        </Field>
        {error ? <p role="alert" className="m-0 text-sm text-danger-text">{error}</p> : null}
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
