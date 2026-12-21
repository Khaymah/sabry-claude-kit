import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import CheckCheck from 'lucide-react/dist/esm/icons/check-check.mjs';
import Eye from 'lucide-react/dist/esm/icons/eye.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.mjs';
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.mjs';
import { PageActions } from '@/components/page';
import { Button } from '@/components/ui/button';
import { ActiveFilters, DateRangeFilter, FILTER_CONTROL, FilterBar, FilterBarSpacer, FoundCount, MoreFilters, SearchFilter, SelectFilter, type ActiveFilter } from '@/components/filters';
import { KpiStrip, StatusBadge, StatusChips } from '@/components/ops';
import { BulkActionBar, ConfirmActionModal, DataTable, ErrorAlert, Pagination, RowActionsMenu, TableRegion, getErrorMessage, type DataTableColumn } from '@/components/shared';
import { SkeletonLine, SkeletonPill, tableLoading } from '@/components/skeleton';
import { intlLocale } from '@/lib/intlLocale';
import { useUrlFilters } from '@/lib/useUrlFilters';
import { RecordDetailSheet } from './RecordSheets';
import { deleteRecords, listRecords, RECORD_OWNERS, RECORD_STATUSES, updateStatus, type RecordRow, type RecordStatus } from './mockApi';
import { STATUS_TONE } from './status';

type StatusFilter = RecordStatus | 'all';

export default function RecordsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const url = useUrlFilters();
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);
  const [sort, setSort] = useState<{ key: keyof RecordRow; dir: 'ASC' | 'DESC' }>({ key: 'createdAt', dir: 'DESC' });
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [openRow, setOpenRow] = useState<RecordRow | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);

  const status = (url.get('status') || 'all') as StatusFilter;
  const search = url.get('q');
  const owner = url.get('owner');
  const from = url.get('from');
  const to = url.get('to');

  const setFilter = (changes: Record<string, string>) => {
    url.patch(changes);
    setPage(1);
    setSelected(new Set());
  };

  const query = { page, limit, sortKey: sort.key, sortDir: sort.dir, search, status, owner, from, to };
  const list = useQuery({ queryKey: ['records', query], queryFn: () => listRecords(query), placeholderData: keepPreviousData });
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

  const columns = useMemo<Array<DataTableColumn<RecordRow>>>(
    () => [
      {
        id: 'name',
        header: t('records.table.name'),
        sortKey: 'name',
        skeleton: <SkeletonLine lineClassName="w-28" />,
        cell: (row) => (
          <div className="flex items-center gap-1.5">
            <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-primary-text">{row.name.charAt(0)}</span>
            <span className="flex flex-col">
              <span className="font-medium text-strong">{row.name}</span>
              <bdi dir="ltr" className="text-[11px] text-muted-foreground">#{row.id}</bdi>
            </span>
          </div>
        ),
      },
      { id: 'phone', header: t('records.table.phone'), skeleton: <SkeletonLine lineClassName="w-28" />, cell: (row) => <bdi dir="ltr" className="tabular-nums">{row.phone}</bdi> },
      { id: 'owner', header: t('records.table.owner'), sortKey: 'owner', cell: (row) => row.owner },
      {
        id: 'status',
        header: t('records.table.status'),
        sortKey: 'status',
        skeleton: <SkeletonPill />,
        cell: (row) => <StatusBadge tone={STATUS_TONE[row.status]}>{t(`records.status.${row.status}`)}</StatusBadge>,
      },
      { id: 'amount', header: t('records.table.amount'), sortKey: 'amount', cellClassName: 'tabular-nums', cell: (row) => <bdi dir="ltr">{money.format(row.amount)}</bdi> },
      { id: 'created', header: t('records.table.created'), sortKey: 'createdAt', cell: (row) => <bdi>{row.createdAt}</bdi> },
      {
        id: 'actions',
        header: <span className="sr-only">{t('common.actions')}</span>,
        headerClassName: 'w-12',
        skeleton: <span />,
        cell: (row) => (
          <RowActionsMenu
            actions={[
              { id: 'view', label: t('records.actions.view'), icon: Eye, onSelect: () => setOpenRow(row) },
              { id: 'done', label: t('records.actions.markDone'), icon: CheckCheck, hidden: row.status === 'done', onSelect: () => markDone.mutate([row.id]) },
              { id: 'delete', label: t('common.delete'), icon: Trash2, tone: 'danger', separatorBefore: true, onSelect: () => setConfirmDelete([row.id]) },
            ]}
          />
        ),
      },
    ],
    [t, money, markDone],
  );

  const active: ActiveFilter[] = [
    search ? { key: 'q', label: `"${search}"`, onRemove: () => setFilter({ q: '' }) } : null,
    owner ? { key: 'owner', label: owner, onRemove: () => setFilter({ owner: '' }) } : null,
    from || to ? { key: 'range', label: `${from || '…'} – ${to || '…'}`, onRemove: () => setFilter({ from: '', to: '' }) } : null,
  ].filter((item): item is ActiveFilter => item !== null);

  const selectedIds = [...selected];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <PageActions>
        <Button type="button">
          <Plus aria-hidden />
          {t('records.create')}
        </Button>
      </PageActions>

      <KpiStrip
        label={t('records.kpis')}
        loading={list.isPending}
        items={[
          { label: t('records.kpi.openAmount'), value: stats ? money.format(stats.openAmount) : undefined },
          { label: t('records.kpi.blockedAmount'), value: stats ? money.format(stats.blockedAmount) : undefined, tone: 'danger' },
          { label: t('records.kpi.oldestNew'), value: stats ? (stats.oldestNewDays === null ? '—' : t('records.kpi.days', { count: stats.oldestNewDays, formatted: format.format(stats.oldestNewDays) })) : undefined, tone: 'warning' },
        ]}
      />

      <FilterBar label={t('records.filters')}>
        <StatusChips<StatusFilter>
          label={t('records.table.status')}
          value={status}
          loading={list.isPending}
          onChange={(next) => setFilter({ status: next === 'all' ? '' : next })}
          chips={(['all', ...RECORD_STATUSES] as StatusFilter[]).map((value) => ({ value, label: t(`records.status.${value}`), count: counts?.[value] }))}
        />
        <SearchFilter label={t('records.search')} placeholder={t('records.search')} value={search} onChange={(q) => setFilter({ q })} />
        <SelectFilter
          label={t('records.table.owner')}
          value={owner}
          onChange={(next) => setFilter({ owner: next })}
          options={[{ value: '', label: t('records.allOwners') }, ...RECORD_OWNERS.map((item) => ({ value: item, label: item }))]}
        />
        <MoreFilters activeCount={from || to ? 1 : 0}>
          <span className="text-xs text-muted-foreground">{t('filters.dateRange')}</span>
          <DateRangeFilter from={from} to={to} onChange={(next) => setFilter(next)} />
        </MoreFilters>
        <FilterBarSpacer />
        <FoundCount>{list.data ? t('records.found', { count: list.data.total, formatted: format.format(list.data.total) }) : null}</FoundCount>
        <button type="button" onClick={() => void list.refetch()} disabled={list.isFetching} className={`${FILTER_CONTROL} flex items-center gap-1 hover:bg-accent disabled:opacity-60`}>
          <RefreshCw className={`size-3.5 ${list.isFetching ? 'animate-spin' : ''}`} aria-hidden />
          {t('common.refresh')}
        </button>
      </FilterBar>

      <ActiveFilters filters={active} onClearAll={() => setFilter({ q: '', owner: '', from: '', to: '', status: '' })} />

      <BulkActionBar count={selected.size} onClear={() => setSelected(new Set())}>
        <Button size="sm" variant="outline" disabled={markDone.isPending} onClick={() => markDone.mutate(selectedIds)}>
          <CheckCheck aria-hidden />
          {t('records.actions.markDone')}
        </Button>
        <Button size="sm" variant="destructive" onClick={() => setConfirmDelete(selectedIds)}>
          <Trash2 aria-hidden />
          {t('common.delete')}
        </Button>
      </BulkActionBar>

      {list.isError ? <ErrorAlert error={list.error} /> : null}

      <TableRegion>
        <DataTable
          columns={columns}
          rows={rows}
          {...tableLoading(list, limit)}
          getRowKey={(row) => row.id}
          onRowClick={(row) => setOpenRow(row)}
          sortKey={sort.key}
          sortDir={sort.dir}
          onSort={(key) => setSort((prev) => ({ key: key as keyof RecordRow, dir: prev.key === key && prev.dir === 'DESC' ? 'ASC' : 'DESC' }))}
          selection={{ selected, onChange: setSelected }}
        />
        <Pagination
          page={page}
          limit={limit}
          rowCount={rows.length}
          totalCount={list.data?.total}
          isFetching={list.isFetching}
          isFetched={list.isFetched}
          onPrev={() => setPage((p) => Math.max(1, p - 1))}
          onNext={() => setPage((p) => p + 1)}
          onPage={setPage}
          onPageSizeChange={(next) => {
            setLimit(next);
            setPage(1);
          }}
        />
      </TableRegion>

      <RecordDetailSheet row={openRow} onClose={() => setOpenRow(null)} onDelete={(row) => setConfirmDelete([row.id])} />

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
