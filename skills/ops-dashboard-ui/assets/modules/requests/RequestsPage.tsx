import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import { useAccess } from '@/app/access';
import { nameOf, useDirectory } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { ActiveFilters, SelectFilter } from '@/components/filters';
import { Avatar, Countdown, PersonLink, PhoneLinks, StatusBadge, StatusChips, StatusHelp } from '@/components/ops';
import { Field } from '@/components/page';
import { BulkActionBar, ConfirmActionModal, RowActionsMenu } from '@/components/shared';
import { RowFacts, SmartTable, type GroupDef, type SmartColumn } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { usePhone } from '@/hooks/usePhone';
import { ago, formatDate, formatNumber } from '@/lib/formatDate';
import { useNow } from '@/lib/useNow';
import { useUrlFilters } from '@/lib/useUrlFilters';
import { cn } from '@/lib/utils';
import { FilterPanel } from './FilterPanel';
import { FILTER_KEYS, inTime, matches, nextBucket, type Filters } from './filters';
import { STAGE_TONE, TIER_TONE } from './look';
import { chiefsOf, patchRequest, removeRequests, useRequests } from './store';
import { CHANNELS, CITIES, ONLINE, PRIORITIES, SERVICES, STAGES, tierOf, TIERS, type Priority, type ServiceRequest, type Stage } from './types';
import { useStates } from './useStates';

const TIMES = ['late', '1', '2', '3', '5'];
const LOOK = { tierOf, teamOf: chiefsOf };

export default function RequestsPage() {
  const { t } = useTranslation();
  const url = useUrlFilters();
  const phone = usePhone();
  const now = useNow(30_000);
  const all = useRequests();
  const states = useStates();
  const { can } = useAccess();
  useDirectory();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [asking, setAsking] = useState<string[] | null>(null);
  const stage = (url.get('stage') || 'all') as Stage | 'all';
  const group = url.get('src');
  const sub = url.get('sub');
  const time = url.get('time');
  const filters: Filters = Object.fromEntries(FILTER_KEYS.map((key) => [key, url.get(key)]));
  const patch = (next: Record<string, string>) => {
    url.patch(next);
    setSelected(new Set());
  };
  const online = (r: ServiceRequest) => ONLINE.includes(r.channel);
  const inSource = (r: ServiceRequest, wanted = sub) => (!group || (group === 'online') === online(r)) && (!wanted || r.channel === wanted);
  const base = all.filter((r) => inSource(r) && inTime(r, time, now) && matches(r, filters, LOOK));
  const rows = base.filter((r) => stage === 'all' || r.stage === stage);
  const day = (value: string) => formatDate(`${value}T12:00`);
  const labelOf = (key: string, value: string): string => {
    if (key === 'team') return t('requests.teamOf', { name: nameOf(value) });
    if (key === 'owner') return value === 'none' ? t('people.unassigned') : nameOf(value);
    if (key === 'from' || key === 'to') return `${t(`filters.${key}`)} ${day(value)}`;
    const range = /^(budget|deposit)(Min|Max)$/.exec(key);
    if (range) return `${t(`requests.${range[1]}`)} ${t(range[2] === 'Min' ? 'filters.from' : 'filters.to')} ${formatNumber(Number(value))}`;
    return value.split(',').map((x) => t(`requests.${key}.${x}`)).join(t('requests.comma'));
  };
  const active = FILTER_KEYS.filter((key) => filters[key]).map((key) => ({ key, label: labelOf(key, filters[key]!), onRemove: () => patch({ [key]: '' }) }));
  const money = (value: number | null) => (value === null ? '—' : formatNumber(value));
  const choices = (values: readonly string[], key: string) => values.map((value) => ({ value, label: t(`requests.${key}.${value}`) }));
  const owners = [{ value: 'none', label: t('people.unassigned') }, ...[...new Set(all.flatMap((r) => r.owner ?? []))].map((value) => ({ value, label: nameOf(value) }))];
  const columns: Array<SmartColumn<ServiceRequest>> = [
    { id: 'name', label: t('requests.customer'), value: (r) => r.name, text: (r) => `${r.name} ${r.id}`, filter: { kind: 'text' }, total: 'count', formatTotal: (n) => t('requests.total.all', { count: n, formatted: formatNumber(n) }), cell: (r) => <span className="flex items-center gap-1.5"><Avatar name={r.name} size="size-7" /><span className="flex min-w-0 flex-col"><span className="font-medium text-strong">{r.name}</span><bdi dir="ltr" className="self-start text-[11px] text-muted-foreground">#{r.id}</bdi></span></span> },
    { id: 'phone', label: t('people.phone'), value: (r) => r.phone, filter: { kind: 'text' }, sortable: false, card: 'contact', cell: (r) => <PhoneLinks phone={r.phone} /> },
    { id: 'stage', label: t('requests.stageTitle'), value: (r) => STAGES.indexOf(r.stage), filter: { kind: 'choice', options: choices(STAGES, 'stage'), of: (r) => r.stage }, text: (r) => t(`requests.stage.${r.stage}`), out: (r) => t(`requests.stage.${r.stage}`), card: 'badge', cell: (r) => <StatusBadge tone={STAGE_TONE[r.stage]}>{t(`requests.stage.${r.stage}`)}</StatusBadge> },
    { id: 'due', label: t('requests.due'), total: (list) => { const late = list.filter((r) => r.due !== null && r.due < now).length; return t('requests.total.late', { count: late, formatted: formatNumber(late) }); }, value: (r) => r.due, filter: { kind: 'date' }, out: (r) => (r.due ? new Date(r.due) : null), cell: (r) => (r.due ? <Countdown to={r.due} /> : <span className="text-muted-foreground">—</span>) },
    { id: 'owner', label: t('requests.owner'), value: (r) => (r.owner ? nameOf(r.owner) : ''), filter: { kind: 'choice', options: owners, of: (r) => r.owner ?? 'none' }, cell: (r) => <PersonLink id={r.owner} empty={t('people.unassigned')} /> },
    { id: 'priority', label: t('requests.priorityTitle'), value: (r) => PRIORITIES.indexOf(r.priority), filter: { kind: 'choice', options: choices(PRIORITIES, 'priority'), of: (r) => r.priority }, text: (r) => t(`requests.priority.${r.priority}`), out: (r) => t(`requests.priority.${r.priority}`), cell: (r) => t(`requests.priority.${r.priority}`), edit: { options: choices(PRIORITIES, 'priority'), of: (r) => r.priority, can: (r) => r.stage !== 'closed' && r.stage !== 'cancelled' } },
    { id: 'tier', label: t('requests.tierTitle'), value: (r) => r.score, filter: { kind: 'choice', options: choices(TIERS, 'tier'), of: (r) => tierOf(r.score) }, cell: (r) => <StatusBadge tone={TIER_TONE[tierOf(r.score)]}><bdi>{r.score}%</bdi>&nbsp;{t(`requests.tier.${tierOf(r.score)}`)}</StatusBadge> },
    { id: 'services', label: t('requests.serviceTitle'), card: 'wide', filter: { kind: 'choice', options: choices(SERVICES, 'service'), of: (r) => r.services }, value: (r) => r.services.map((x) => t(`requests.service.${x}`)).join(t('requests.comma')), cell: (r) => r.services.map((x) => t(`requests.service.${x}`)).join(t('requests.comma')) },
    { id: 'budget', label: t('requests.budget'), filter: { kind: 'number' }, total: 'sum', formatTotal: (n) => <bdi className="tabular-nums">{formatNumber(n)}</bdi>, value: (r) => r.budget, cell: (r) => <bdi className="tabular-nums">{money(r.budget)}</bdi> },
    { id: 'city', label: t('requests.cityTitle'), hidden: true, value: (r) => t(`requests.city.${r.city}`), filter: { kind: 'choice', options: choices(CITIES, 'city'), of: (r) => r.city }, cell: (r) => t(`requests.city.${r.city}`) },
    { id: 'channel', label: t('requests.channelTitle'), hidden: true, value: (r) => t(`requests.channel.${r.channel}`), filter: { kind: 'choice', options: choices(CHANNELS, 'channel'), of: (r) => r.channel }, cell: (r) => t(`requests.channel.${r.channel}`) },
    { id: 'last', label: t('requests.last'), hidden: true, value: (r) => r.last, filter: { kind: 'date' }, out: (r) => (r.last ? new Date(r.last) : null), cell: (r) => (r.last ? ago(r.last, now) : '—') },
    { id: 'created', label: t('requests.created'), hidden: true, value: (r) => r.created, filter: { kind: 'date' }, out: (r) => new Date(r.created), cell: (r) => <bdi>{formatDate(r.created)}</bdi> },
  ];
  const groups: Array<GroupDef<ServiceRequest>> = [
    { id: 'when', label: t('requests.due'), sort: 'due', of: (r) => { const b = nextBucket(r.due, now); return { id: b.id, rank: b.rank, label: t(`requests.when.${b.id}`) }; } },
    { id: 'stage', label: t('requests.stageTitle'), of: (r) => ({ id: r.stage, rank: STAGES.indexOf(r.stage), label: t(`requests.stage.${r.stage}`) }) },
    { id: 'tier', label: t('requests.tierTitle'), of: (r) => ({ id: tierOf(r.score), rank: TIERS.indexOf(tierOf(r.score)), label: t(`requests.tier.${tierOf(r.score)}`) }) },
    { id: 'owner', label: t('requests.owner'), of: (r) => ({ id: r.owner ?? 'none', rank: r.owner ? 1 : 0, label: r.owner ? nameOf(r.owner) : t('people.unassigned') }) },
  ];
  const timing = <SelectFilter label={t('requests.due')} value={time} onChange={(v) => patch({ time: v })} className={cn('max-md:h-11 max-md:max-w-none max-md:rounded-xl', time === 'late' && 'border-destructive text-danger-text')} options={[{ value: '', label: t('requests.due') }, ...TIMES.map((value) => ({ value, label: value === 'late' ? t('requests.when.late') : t('requests.within', { count: Number(value) }) }))]} />;
  const ids = [...selected];
  const remove = () => {
    const undo = removeRequests(asking!);
    toast(t('requests.deleted', { count: asking!.length }), { action: { label: t('common.undo'), onClick: undo } });
    setAsking(null);
    setSelected(new Set());
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <StatusChips<string>
        label={t('requests.source')}
        value={group || 'all'}
        onChange={(v) => patch({ src: v === 'all' ? '' : v, sub: '' })}
        chips={[{ value: 'all', label: t('requests.sources.all'), count: all.length }, { value: 'online', label: t('requests.sources.online'), count: all.filter(online).length }, { value: 'direct', label: t('requests.sources.direct'), count: all.filter((r) => !online(r)).length }]}
        sub={group ? { label: t('requests.channelTitle'), value: sub || 'all', onChange: (v) => patch({ sub: v === 'all' ? '' : v }), chips: [{ value: 'all', label: t('requests.all'), count: all.filter((r) => inSource(r, '')).length }, ...CHANNELS.filter((c) => ONLINE.includes(c) === (group === 'online')).map((c) => ({ value: c as string, label: t(`requests.channel.${c}`), count: all.filter((r) => r.channel === c).length }))] } : null}
      />
      <SmartTable<ServiceRequest>
        id="requests"
        rows={rows}
        rowKey={(r) => r.id}
        onOpen={(r) => openSheet('request', r.id, r.name)}
        columns={columns}
        groups={groups}
        emptyText={t('requests.empty')}
        exportName={can('data.export') ? t('requests.title') : undefined}
        resetKey={[stage, group, sub, time, ...FILTER_KEYS.map((k) => filters[k])].join('|')}
        selection={{ selected, onChange: setSelected }}
        onEdit={async (changes) => {
          for (const change of changes) patchRequest(change.row, { priority: change.value as Priority });
          return { ok: changes.map((change) => change.row), failed: [] };
        }}
        expand={(r) => (
          <RowFacts
            items={[
              { label: t('requests.deposit'), value: <bdi className="tabular-nums">{money(r.deposit)}</bdi> },
              { label: t('requests.summary.missed'), value: <bdi className="tabular-nums">{formatNumber(r.missed)}</bdi> },
              { label: t('requests.summary.quotes'), value: <bdi className="tabular-nums">{formatNumber(r.quotes.length)}</bdi> },
              { label: t('requests.summary.note'), value: r.notes[0]?.text ?? '—' },
            ]}
          />
        )}
        lead={<StatusChips<Stage | 'all'> label={t('requests.stageTitle')} value={stage} onChange={(v) => patch({ stage: v === 'all' ? '' : v })} chips={[{ value: 'all', label: t('requests.all'), count: base.length }, ...STAGES.map((x) => ({ value: x, label: t(`requests.stage.${x}`), count: base.filter((r) => r.stage === x).length }))]} />}
        help={<StatusHelp of={states} />}
        filters={<>{phone ? null : timing}<FilterPanel rows={all} filters={filters} count={active.length + (phone && time ? 1 : 0)} onChange={(next) => patch(next)} before={phone ? <Field label={t('requests.due')} className="col-span-2">{timing}</Field> : null} /></>}
        notice={active.length || selected.size ? (
          <div className="notice-enter flex flex-col gap-1.5">
            {active.length ? <ActiveFilters filters={active} onClearAll={() => patch(Object.fromEntries(FILTER_KEYS.map((key) => [key, ''])))} /> : null}
            <BulkActionBar count={selected.size} onClear={() => setSelected(new Set())}>
              <Button size="sm" variant="outline" onClick={() => { openSheet('requestAssign', ids.join(','), t('requests.assign')); setSelected(new Set()); }}>{t('requests.assign')}</Button>
              <SelectFilter label={t('requests.priorityTitle')} value="" onChange={(value) => { if (!value) return; patchRequest(ids.filter((id) => all.some((r) => r.id === id && r.stage !== 'closed' && r.stage !== 'cancelled')), { priority: value as Priority }); toast.success(t('requests.saved')); setSelected(new Set()); }} options={[{ value: '', label: t('requests.priorityTitle') }, ...choices(PRIORITIES, 'priority')]} />
              {can('requests.delete') ? <Button size="sm" variant="destructive" onClick={() => setAsking(ids)}>{t('common.delete')}</Button> : null}
            </BulkActionBar>
          </div>
        ) : null}
        action={can('requests.create') ? <Button size="sm" className="h-8" aria-haspopup="dialog" onClick={() => openSheet('requestForm', 'new', t('requests.create'))}><Plus aria-hidden />{t('requests.create')}</Button> : null}
        actions={(r) => (
          <RowActionsMenu
            actions={[
              { id: 'open', label: t('requests.open'), onSelect: () => openSheet('request', r.id, r.name) },
              { id: 'edit', label: t('common.edit'), onSelect: () => openSheet('requestForm', r.id, t('requests.edit')) },
              { id: 'assign', label: t('requests.assign'), onSelect: () => openSheet('requestAssign', r.id, t('requests.assign')) },
              { id: 'delete', label: t('common.delete'), tone: 'danger', separatorBefore: true, hidden: !can('requests.delete'), onSelect: () => setAsking([r.id]) },
            ]}
          />
        )}
      />
      <ConfirmActionModal open={asking !== null} destructive title={t('requests.askDelete', { count: asking?.length ?? 0 })} description={t('requests.askDeleteHint')} confirmText={t('common.delete')} onConfirm={remove} onClose={() => setAsking(null)} />
    </div>
  );
}
