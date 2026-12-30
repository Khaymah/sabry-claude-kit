import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import CheckCheck from 'lucide-react/dist/esm/icons/check-check.mjs';
import Eye from 'lucide-react/dist/esm/icons/eye.mjs';
import Pencil from 'lucide-react/dist/esm/icons/pencil.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.mjs';
import { ActiveFilters, DateRangeFilter, MoreFilters, SelectFilter, type ActiveFilter } from '@/components/filters';
import { Avatar, KpiStrip, PhoneLinks, StatusBadge, StatusChips, StatusHelp, type StateSet } from '@/components/ops';
import { BulkActionBar, ConfirmActionModal, ErrorAlert, RowActionsMenu, getErrorMessage } from '@/components/shared';
import { SkeletonLine, SkeletonPill } from '@/components/skeleton';
import { RowFacts, SmartTable, type GroupDef, type SmartColumn, type TableQuery } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { formatDate } from '@/lib/formatDate';
import { intlLocale } from '@/lib/intlLocale';
import { useUrlFilters } from '@/lib/useUrlFilters';
import { RecordDetailSheet, RecordFormSheet } from './RecordSheets';
import { RECORD_OWNERS, RECORD_STATUSES, deleteRecords, listRecords, moveRecord, recordsSnapshot, updateOwners, updateStatus, type ListQuery, type RecordGroup, type RecordRow, type RecordStatus } from './mockApi';
import { STATUS_TONE } from './status';

type StatusFilter = RecordStatus | 'all';
const SORT_KEY: Record<string, keyof RecordRow> = { name: 'name', owner: 'owner', status: 'status', amount: 'amount', created: 'createdAt' };

export default function RecordsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const url = useUrlFilters();
  const [asked, setAsked] = useState<TableQuery | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [openRow, setOpenRow] = useState<RecordRow | null>(null);
  const [form, setForm] = useState<{ row: RecordRow | null; open: boolean; seq: number }>({ row: null, open: false, seq: 0 });
  const openForm = (row: RecordRow | null) => setForm({ row, open: true, seq: form.seq + 1 });
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);

  const status = (url.get('status') || 'all') as StatusFilter;
  const owner = url.get('owner');
  const from = url.get('from');
  const to = url.get('to');
  const setFilter = (changes: Record<string, string>) => {
    url.patch(changes);
    setSelected(new Set());
  };

  const query: ListQuery = {
    page: asked?.page ?? 1,
    limit: asked?.limit ?? 25,
    search: asked?.search ?? '',
    sortKey: asked?.sort ? SORT_KEY[asked.sort.id] : undefined,
    sortDir: asked?.sort?.dir ?? 'DESC',
    group: (asked?.group ?? null) as RecordGroup | null,
    status,
    owner,
    from,
    to,
    conditions: asked?.conditions,
  };
  const list = useQuery({ queryKey: ['records', query], queryFn: () => listRecords(query), placeholderData: keepPreviousData, enabled: asked !== null });
  const rows = list.data?.rows ?? [];
  const counts = list.data?.counts;
  const stats = list.data?.stats;
  const format = new Intl.NumberFormat(intlLocale());
  const money = useMemo(() => new Intl.NumberFormat(intlLocale(), { style: 'currency', currency: 'EGP', maximumFractionDigits: 0 }), []);

  const finish = async (result: { ok: string[]; failed: string[] }) => {
    if (result.failed.length) toast.warning(t('bulk.partial', { ok: result.ok.length, failed: result.failed.length }));
    else toast.success(t('bulk.done', { count: result.ok.length }));
    setSelected(new Set(result.failed));
    await queryClient.invalidateQueries({ queryKey: ['records'] });
  };
  const markDone = useMutation({ mutationFn: (ids: string[]) => updateStatus(ids, 'done'), onSuccess: finish, onError: (err) => toast.error(getErrorMessage(err)) });
  const remove = useMutation({
    mutationFn: (ids: string[]) => deleteRecords(ids),
    onSuccess: async (result) => {
      setConfirmDelete(null);
      setOpenRow(null);
      await finish(result);
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const reload = () => queryClient.invalidateQueries({ queryKey: ['records'] }, { throwOnError: true });
  const saved = async <R,>(save: Promise<R>) => {
    try {
      return await save;
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['records'] });
    }
  };
  const assignSelected = useMutation({ mutationFn: (next: string) => updateOwners([...selected].map((id) => ({ id, owner: next }))), onSuccess: finish, onError: (err) => toast.error(getErrorMessage(err)) });

  const columns: Array<SmartColumn<RecordRow>> = [
    {
      id: 'name',
      label: t('records.table.name'),
      value: (row) => row.name,
      filter: { kind: 'text' },
      skeleton: <SkeletonLine lineClassName="w-28" />,
      cell: (row) => (
        <span className="flex items-center gap-1.5">
          <Avatar name={row.name} size="size-7" />
          <span className="flex min-w-0 flex-col">
            <span className="font-medium text-strong">{row.name}</span>
            <bdi dir="ltr" className="self-start text-[11px] text-muted-foreground">#{row.id}</bdi>
          </span>
        </span>
      ),
    },
    { id: 'phone', label: t('records.table.phone'), value: (row) => row.phone, filter: { kind: 'text' }, sortable: false, card: 'contact', skeleton: <SkeletonLine lineClassName="w-28" />, cell: (row) => <PhoneLinks phone={row.phone} /> },
    { id: 'owner', label: t('records.table.owner'), value: (row) => row.owner, filter: { kind: 'choice', options: RECORD_OWNERS.map((value) => ({ value, label: value })) }, edit: { options: RECORD_OWNERS.map((value) => ({ value, label: value })), can: (row) => row.status !== 'done' }, cell: (row) => row.owner },
    { id: 'status', label: t('records.table.status'), value: (row) => row.status, filter: { kind: 'choice', options: RECORD_STATUSES.map((value) => ({ value, label: t(`records.status.${value}`), count: counts?.[value] })) }, text: (row) => t(`records.status.${row.status}`), card: 'badge', skeleton: <SkeletonPill />, cell: (row) => <StatusBadge tone={STATUS_TONE[row.status]}>{t(`records.status.${row.status}`)}</StatusBadge> },
    { id: 'amount', label: t('records.table.amount'), value: (row) => row.amount, filter: { kind: 'number' }, cell: (row) => <bdi dir="ltr" className="tabular-nums">{money.format(row.amount)}</bdi> },
    { id: 'created', label: t('records.table.created'), value: (row) => row.createdAt, filter: { kind: 'date' }, cell: (row) => <bdi>{formatDate(row.createdAt)}</bdi> },
  ];
  const groups: Array<GroupDef<RecordRow>> = [
    { id: 'status', label: t('records.table.status'), of: (row) => ({ id: row.status, rank: RECORD_STATUSES.indexOf(row.status), label: t(`records.status.${row.status}`) }) },
    { id: 'owner', label: t('records.table.owner'), of: (row) => ({ rank: RECORD_OWNERS.indexOf(row.owner), label: row.owner }) },
  ];
  const states: StateSet = {
    id: 'status',
    title: t('records.table.status'),
    rows: RECORD_STATUSES.map((value) => ({ label: t(`records.status.${value}`), tone: STATUS_TONE[value], meaning: t(`records.states.${value}.meaning`), next: t(`records.states.${value}.next`) })),
  };
  const active: ActiveFilter[] = [
    owner ? { key: 'owner', label: owner, onRemove: () => setFilter({ owner: '' }) } : null,
    from || to ? { key: 'range', label: `${from || '…'} – ${to || '…'}`, onRemove: () => setFilter({ from: '', to: '' }) } : null,
  ].filter((item): item is ActiveFilter => item !== null);
  const selectedIds = [...selected];
  const amount = (value: number) => <bdi dir="ltr">{money.format(value)}</bdi>;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <KpiStrip
        label={t('records.kpis')}
        loading={list.isPending}
        items={[
          { label: t('records.kpi.openAmount'), value: stats ? money.format(stats.openAmount) : undefined },
          { label: t('records.kpi.blockedAmount'), value: stats ? money.format(stats.blockedAmount) : undefined, tone: 'danger' },
          { label: t('records.kpi.oldestNew'), value: stats ? (stats.oldestNewDays === null ? '—' : t('records.kpi.days', { count: stats.oldestNewDays, formatted: format.format(stats.oldestNewDays) })) : undefined, tone: 'warning' },
        ]}
      />

      {list.isError ? <ErrorAlert error={list.error} /> : null}

      <SmartTable<RecordRow>
        id="records"
        rows={rows}
        rowKey={(row) => row.id}
        onOpen={setOpenRow}
        columns={columns}
        groups={groups}
        group="none"
        exportName={t('records.title')}
        resetKey={[status, owner, from, to].join('|')}
        remote={{
          total: list.data?.total ?? 0,
          conditions: true,
          countFor: async (conditions) => (await listRecords({ ...query, page: 1, limit: 0, conditions })).total,
          pending: list.isPending,
          refetching: list.isPlaceholderData,
          onQuery: (next) => { setAsked(next); if (next.search !== asked?.search) setSelected(new Set()); },
          groupTotals: list.data?.groups,
          totals: list.data ? { name: t('records.totals.records', { count: list.data.totals.records, formatted: format.format(list.data.totals.records) }), status: t('records.totals.blocked', { count: list.data.totals.blocked, formatted: format.format(list.data.totals.blocked) }), amount: amount(list.data.totals.amount) } : undefined,
          groupSums: list.data ? Object.fromEntries(Object.entries(list.data.groupSums).map(([key, sum]) => [key, { amount: amount(sum.amount) }])) : undefined,
          exportRows: async () => (await listRecords({ ...query, page: 1, limit: list.data?.total ?? 0 })).rows,
        }}
        selection={{ selected, onChange: setSelected }}
        onEdit={(changes) => saved(updateOwners(changes.map((change) => ({ id: change.row, owner: change.value }))))}
        onMove={(move) => saved(moveRecord(move))}
        onReload={reload}
        narrowed={status !== 'all' || Boolean(owner || from || to)}
        expand={(row) => {
          const others = recordsSnapshot().filter((item) => item.owner === row.owner && item.id !== row.id);
          const last = others.reduce<RecordRow | null>((newest, item) => (newest && newest.createdAt >= item.createdAt ? newest : item), null);
          return (
            <RowFacts
              items={[
                { label: t('records.summary.others'), value: <bdi className="tabular-nums">{format.format(others.length)}</bdi> },
                { label: t('records.summary.open'), value: amount(others.reduce((sum, item) => (item.status === 'done' ? sum : sum + item.amount), 0)) },
                { label: t('records.summary.last'), value: last ? <bdi>{last.name}</bdi> : '—' },
              ]}
            />
          );
        }}
        lead={
          <StatusChips<StatusFilter>
            label={t('records.table.status')}
            value={status}
            loading={list.isPending}
            onChange={(next) => setFilter({ status: next === 'all' ? '' : next })}
            chips={(['all', ...RECORD_STATUSES] as StatusFilter[]).map((value) => ({ value, label: t(`records.status.${value}`), count: counts?.[value] }))}
          />
        }
        help={<StatusHelp of={[states]} />}
        filters={
          <MoreFilters label={t('records.filters')} activeCount={active.length}>
            <SelectFilter
              label={t('records.table.owner')}
              value={owner}
              onChange={(next) => setFilter({ owner: next })}
              options={[{ value: '', label: t('records.allOwners') }, ...RECORD_OWNERS.map((item) => ({ value: item, label: item }))]}
            />
            <span className="text-xs text-muted-foreground">{t('filters.dateRange')}</span>
            <DateRangeFilter from={from} to={to} onChange={(next) => setFilter(next)} />
          </MoreFilters>
        }
        notice={
          <>
            {active.length ? <ActiveFilters filters={active} onClearAll={() => setFilter({ owner: '', from: '', to: '' })} /> : null}
            {selected.size ? (
              <div className="notice-enter">
                <BulkActionBar count={selected.size} onClear={() => setSelected(new Set())}>
                  <SelectFilter label={t('records.actions.assign')} value="" onChange={(next) => { if (next) assignSelected.mutate(next); }} options={[{ value: '', label: t('records.actions.assign') }, ...RECORD_OWNERS.map((value) => ({ value, label: value }))]} />
                  <Button size="sm" variant="outline" disabled={markDone.isPending} onClick={() => markDone.mutate(selectedIds)}><CheckCheck aria-hidden />{t('records.actions.markDone')}</Button>
                  <Button size="sm" variant="destructive" onClick={() => setConfirmDelete(selectedIds)}><Trash2 aria-hidden />{t('common.delete')}</Button>
                </BulkActionBar>
              </div>
            ) : null}
          </>
        }
        action={<Button type="button" aria-haspopup="dialog" className="h-8 md:h-8" onClick={() => openForm(null)}><Plus aria-hidden />{t('records.create')}</Button>}
        actions={(row) => (
          <RowActionsMenu
            actions={[
              { id: 'view', label: t('records.actions.view'), icon: Eye, onSelect: () => setOpenRow(row) },
              { id: 'edit', label: t('common.edit'), icon: Pencil, onSelect: () => openForm(row) },
              { id: 'done', label: t('records.actions.markDone'), icon: CheckCheck, hidden: row.status === 'done', onSelect: () => markDone.mutate([row.id]) },
              { id: 'delete', label: t('common.delete'), icon: Trash2, tone: 'danger', separatorBefore: true, onSelect: () => setConfirmDelete([row.id]) },
            ]}
          />
        )}
      />

      <RecordDetailSheet row={openRow} states={states} onClose={() => setOpenRow(null)} onEdit={(row) => openForm(row)} onDelete={(row) => setConfirmDelete([row.id])} />
      <RecordFormSheet key={form.seq} open={form.open} row={form.row} onClose={() => setForm({ ...form, open: false })} onSaved={(row) => { if (openRow) setOpenRow(row); }} />

      <ConfirmActionModal
        open={confirmDelete !== null}
        destructive
        title={t('records.confirmDelete.title', { count: confirmDelete?.length ?? 0 })}
        description={t('records.confirmDelete.description')}
        confirmText={t('common.delete')}
        isPending={remove.isPending}
        onConfirm={() => {
          if (confirmDelete) remove.mutate(confirmDelete);
        }}
        onClose={() => setConfirmDelete(null)}
      />
    </div>
  );
}
