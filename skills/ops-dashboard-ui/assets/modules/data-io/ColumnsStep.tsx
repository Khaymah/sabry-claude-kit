import { useTranslation } from 'react-i18next';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import type { DataSet } from '@/app/datasets';
import { FIELD_CLASS, SectionCard } from '@/components/page';
import { SortList } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { SpecColumn } from './spec';

export function ColumnsStep({ set, picked, onChange }: { set: DataSet; picked: SpecColumn[]; onChange: (next: SpecColumn[]) => void }) {
  const { t } = useTranslation();
  const has = (id: string) => picked.some((c) => c.id === id);
  const groups = [...new Set(set.columns.map((c) => c.groupKey ?? set.titleKey))];
  const nameOf = (c: SpecColumn) => c.label ?? t(set.columns.find((x) => x.id === c.id)!.labelKey);
  return (
    <div className="grid items-start gap-2.5 md:grid-cols-2">
      <SectionCard title={t('dataIo.pickColumns')}>
        {groups.map((g) => {
          const list = set.columns.filter((c) => (c.groupKey ?? set.titleKey) === g);
          const all = list.every((c) => has(c.id));
          return (
            <fieldset key={g} className="m-0 min-w-0 border-0 p-0">
              <legend className="flex w-full items-center justify-between p-0 text-[13px] font-medium text-muted-foreground">{g === set.titleKey ? t(g) : t('dataIo.linked', { name: t(g) })}<button type="button" className="min-h-8 rounded px-1 text-primary-text hover:underline" onClick={() => onChange(all ? picked.filter((x) => !list.some((c) => c.id === x.id)) : [...picked, ...list.filter((c) => !has(c.id)).map(({ id }) => ({ id }))])}>{t(all ? 'dataIo.clearAll' : 'dataIo.pickAll')}</button></legend>
              <div className="grid grid-cols-2 gap-x-3">{list.map((c) => <label key={c.id} className="flex min-h-9 cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0" checked={has(c.id)} onChange={() => onChange(has(c.id) ? picked.filter((x) => x.id !== c.id) : [...picked, { id: c.id }])} />{t(c.labelKey)}</label>)}</div>
            </fieldset>
          );
        })}
      </SectionCard>
      <SectionCard title={`${t('dataIo.order')} · ${picked.length}`}>
        <p className="m-0 text-[13px] text-muted-foreground">{t('dataIo.orderHint')}</p>
        {picked.length ? (
          <SortList<SpecColumn> items={picked} keyOf={(c) => c.id} labelOf={nameOf} onOrder={onChange}>
            {(c) => (
              <span data-picked className="flex items-center gap-1">
                <input aria-label={t('dataIo.nameInFile', { name: nameOf(c) })} maxLength={60} className={cn(FIELD_CLASS, 'h-9 min-w-0 flex-1 md:h-9')} value={nameOf(c)} onChange={(e) => onChange(picked.map((x) => (x.id === c.id ? { ...x, label: e.target.value } : x)))} />
                <Button type="button" variant="ghost" size="sm" className="size-9 shrink-0 p-0" aria-label={t('dataIo.dropColumn', { name: nameOf(c) })} onClick={() => onChange(picked.filter((x) => x.id !== c.id))}><X aria-hidden /></Button>
              </span>
            )}
          </SortList>
        ) : <p className="m-0 text-sm text-danger-text">{t('dataIo.oneColumn')}</p>}
      </SectionCard>
    </div>
  );
}
