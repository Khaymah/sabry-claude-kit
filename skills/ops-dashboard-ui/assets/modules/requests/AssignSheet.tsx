import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { useDirectory } from '@/app/directory';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { SearchFilter } from '@/components/filters';
import { Avatar } from '@/components/ops';
import { submit } from '@/lib/submit';
import { cn } from '@/lib/utils';
import { patchRequest, useRequests } from './store';

export default function AssignSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const rows = useRequests();
  const ids = sheet.id.split(',');
  const [to, setTo] = useState('');
  const [query, setQuery] = useState('');
  const current = ids.length === 1 ? rows.find((r) => r.id === ids[0])?.owner : null;
  const list = people.filter((p) => p.level === 3 && p.active && !p.invited && p.id !== current && `${p.name} ${p.dept}`.toLowerCase().includes(query.trim().toLowerCase()));
  const save = () => {
    const person = people.find((p) => p.id === to);
    if (!person) return;
    patchRequest(ids, { owner: to }, 'assigned', person.name);
    toast.success(t('requests.assigned', { count: ids.length, name: person.name }));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" description={t('requests.assignHint', { count: ids.length })} onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} label={t('requests.assign')} disabled={!to} />}>
      <div className="flex flex-col gap-2">
        <SearchFilter label={t('smart.search')} placeholder={t('requests.findPerson')} value={query} onChange={setQuery} />
        <div role="radiogroup" aria-label={t('requests.owner')} className="flex flex-col gap-1.5">
          {list.map((p) => {
            const load = rows.filter((r) => r.owner === p.id && !['closed', 'cancelled'].includes(r.stage)).length;
            return (
              <label key={p.id} className={cn('relative flex min-h-12 cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-1.5 text-sm has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/30', to === p.id ? 'border-primary-text bg-primary-text/7' : 'border-border hover:bg-accent')}>
                <input type="radio" name={`as-${sheet.key}`} checked={to === p.id} onChange={() => setTo(p.id)} className="absolute inset-0 cursor-pointer opacity-0" />
                <Avatar name={p.name} />
                <span className="min-w-0 flex-1"><span className="block truncate font-medium text-strong">{p.name}</span><span className="block truncate text-xs text-muted-foreground">{p.dept}</span></span>
                <span className="shrink-0 text-xs text-muted-foreground">{t('requests.load', { count: load })}</span>
              </label>
            );
          })}
          {list.length ? null : <p className="m-0 py-3 text-center text-sm text-muted-foreground">{t('requests.nobody')}</p>}
        </div>
      </div>
    </LayerSheet>
  );
}
