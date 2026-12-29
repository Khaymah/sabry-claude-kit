import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useAccess } from '@/app/access';
import { nameOf } from '@/app/directory';
import { KEEP_DAYS, daysLeft, dropItems, restoreItems, useTrash, type TrashItem } from '@/app/trash';
import { StatusBadge, StatusChips } from '@/components/ops';
import { BulkActionBar, ConfirmActionModal } from '@/components/shared';
import { SmartTable } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { ago } from '@/lib/formatDate';
import { useNow } from '@/lib/useNow';

export default function TrashPage() {
  const { t } = useTranslation();
  const now = useNow(60_000);
  const { can } = useAccess();
  const items = useTrash().filter((x) => daysLeft(x, now) > 0);
  const [kind, setKind] = useState('all');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [gone, setGone] = useState<string[] | null>(null);
  const kinds = [...new Set(items.map((x) => x.kind))];
  const kindName = (id: string) => t(`trash.kind.${id}`, { defaultValue: id });
  const back = (ids: string[]) => {
    restoreItems(ids);
    setSelected(new Set());
    toast.success(t('trash.restored', { count: ids.length }));
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <p className="m-0 text-sm text-muted-foreground">{t('trash.hint', { count: KEEP_DAYS })}</p>
      <SmartTable<TrashItem>
        id="trash"
        rows={kind === 'all' ? items : items.filter((x) => x.kind === kind)}
        rowKey={(x) => x.id}
        sort={{ id: 'at', dir: 'DESC' }}
        emptyText={t('trash.empty')}
        selection={can('trash.restore') ? { selected, onChange: setSelected } : undefined}
        lead={kinds.length > 1 || kind !== 'all' ? <StatusChips label={t('trash.type')} value={kind} onChange={setKind} chips={[{ value: 'all', label: t('trash.all'), count: items.length }, ...kinds.map((k) => ({ value: k, label: kindName(k), count: items.filter((x) => x.kind === k).length }))]} /> : null}
        notice={selected.size ? (
          <div className="notice-enter">
            <BulkActionBar count={selected.size} onClear={() => setSelected(new Set())}>
              <Button size="sm" variant="outline" onClick={() => back([...selected])}>{t('trash.restore')}</Button>
              <Button size="sm" variant="destructive" onClick={() => setGone([...selected])}>{t('trash.forever')}</Button>
            </BulkActionBar>
          </div>
        ) : null}
        columns={[
          { id: 'name', label: t('people.name'), value: (x) => x.name, cell: (x) => <span className="flex flex-col items-start"><span className="font-medium text-strong">{x.name}</span>{x.note ? <bdi className="text-xs text-muted-foreground">{x.note}</bdi> : null}</span> },
          { id: 'kind', label: t('trash.type'), card: 'badge', value: (x) => kindName(x.kind), cell: (x) => <StatusBadge tone="gray">{kindName(x.kind)}</StatusBadge> },
          { id: 'by', label: t('trash.by'), value: (x) => nameOf(x.by), cell: (x) => nameOf(x.by) },
          { id: 'at', label: t('trash.at'), value: (x) => x.at, cell: (x) => ago(x.at, now) },
          { id: 'left', label: t('trash.left'), value: (x) => daysLeft(x, now), cell: (x) => <span className={daysLeft(x, now) <= 5 ? 'text-warning-text' : ''}>{t('ops.days', { count: daysLeft(x, now) })}</span> },
        ]}
        actions={can('trash.restore') ? (x) => (
          <span className="flex gap-1.5">
            <Button size="sm" onClick={() => back([x.id])}>{t('trash.restore')}</Button>
            <Button size="sm" variant="destructive" onClick={() => setGone([x.id])}>{t('trash.forever')}</Button>
          </span>
        ) : undefined}
      />
      <ConfirmActionModal open={gone !== null} destructive title={t('trash.ask', { count: gone?.length ?? 0 })} description={t('trash.askHint')} confirmText={t('trash.forever')} onConfirm={() => { dropItems(gone!); setSelected(new Set()); toast.success(t('trash.dropped', { count: gone!.length })); setGone(null); }} onClose={() => setGone(null)} />
    </div>
  );
}
