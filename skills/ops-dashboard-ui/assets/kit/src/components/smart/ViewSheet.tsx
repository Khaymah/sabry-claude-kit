import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Download from 'lucide-react/dist/esm/icons/download.mjs';
import ArrowDownWideNarrow from 'lucide-react/dist/esm/icons/arrow-down-wide-narrow.mjs';
import ArrowUpNarrowWide from 'lucide-react/dist/esm/icons/arrow-up-narrow-wide.mjs';
import SlidersHorizontal from 'lucide-react/dist/esm/icons/settings-2.mjs';
import { ChoiceChips, FIELD_CLASS } from '@/components/page';
import { Sheet } from '@/components/sheet';
import { Button } from '@/components/ui/button';
import { ColumnsList, ViewOptions, type ViewOptionsProps } from './ColumnsMenu';
import { LIMITS, type TableView } from './tableView';

export interface ViewSheetProps {
  columns: Array<{ id: string; label: string }>;
  sortable: Array<{ id: string; label: string }>;
  groups: Array<{ id: string; label: string }>;
  view: TableView;
  sort: TableView['sort'];
  change: (next: Partial<TableView>) => void;
  reset: () => void;
  onGroup: (group: string) => void;
  onExport?: () => void;
  hasTotals?: boolean;
  folding?: ViewOptionsProps['folding'];
}

export function ViewSheet({ columns, sortable, groups, view, sort, change, reset, onGroup, onExport, hasTotals, folding }: ViewSheetProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const up = sort?.dir !== 'DESC';
  const Direction = up ? ArrowUpNarrowWide : ArrowDownWideNarrow;
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-label={t('smart.view')} onClick={() => setOpen(true)} className="flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-input bg-muted text-muted-foreground active:bg-accent">
        <SlidersHorizontal className="size-[18px]" aria-hidden />
      </button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('smart.view')}
        footer={<><Button variant="outline" onClick={reset}>{t('smart.restore')}</Button><Button onClick={() => setOpen(false)}>{t('common.done')}</Button></>}
      >
        <div className="flex flex-col gap-4">
          {onExport ? <Button variant="outline" className="h-10" onClick={onExport}><Download aria-hidden />{t('smart.export')}</Button> : null}
          {groups.length ? <ChoiceChips label={t('smart.groupBy')} value={view.group} onChange={onGroup} options={[...groups.map((g) => ({ value: g.id, label: g.label })), { value: 'none', label: t('smart.noGroups') }]} /> : null}
          {hasTotals || folding ? <div className="flex flex-col gap-1"><ViewOptions hasTotals={hasTotals} folding={folding} view={view} change={change} /></div> : null}
          <div className="flex flex-col gap-1">
            <span className="text-[13px] font-medium text-muted-foreground">{t('smart.sortBy')}</span>
            <div className="flex items-center gap-1.5">
              <select aria-label={t('smart.sortBy')} className={FIELD_CLASS} value={sort?.id ?? ''} onChange={(e) => change({ sort: e.target.value ? { id: e.target.value, dir: sort?.dir ?? 'ASC' } : null, cleared: !e.target.value })}>
                <option value="">{t('smart.defaultSort')}</option>
                {sortable.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
              <Button variant="outline" className="size-11 shrink-0 px-0" disabled={!sort} aria-label={up ? t('smart.ascending') : t('smart.descending')} onClick={() => sort && change({ sort: { id: sort.id, dir: up ? 'DESC' : 'ASC' } })}><Direction aria-hidden /></Button>
            </div>
          </div>
          <ChoiceChips<number> label={t('smart.cardsPerPage')} value={view.limit} onChange={(limit) => change({ limit })} options={LIMITS.map((n) => ({ value: n, label: String(n) }))} />
          {columns.length ? (
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-medium text-muted-foreground">{t('smart.cardFields')}</span>
              <ColumnsList columns={columns} view={view} change={change} />
            </div>
          ) : null}
        </div>
      </Sheet>
    </>
  );
}
