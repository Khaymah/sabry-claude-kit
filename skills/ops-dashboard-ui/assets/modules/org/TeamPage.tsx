import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Maximize from 'lucide-react/dist/esm/icons/maximize.mjs';
import Minus from 'lucide-react/dist/esm/icons/minus.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import { PersonBadge } from '@/app/PersonSheets';
import { useAccess } from '@/app/access';
import { nameOf, useDirectory, type Person } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { SearchFilter } from '@/components/filters';
import { FILTER_CONTROL } from '@/components/filters/styles';
import { PersonLink, PhoneLinks, StatusChips } from '@/components/ops';
import { PhoneAction, SmartTable } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { usePhone } from '@/hooks/usePhone';
import { formatDate } from '@/lib/formatDate';
import { crossFade } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { OrgChart } from './OrgChart';
import { PeopleTree } from './PeopleTree';
import { PersonFace } from './PersonFace';
import { PersonMenu } from './PersonMenu';
import { ZOOM } from './move';

type View = 'chart' | 'list';
type State = 'all' | 'active' | 'invited' | 'stopped';
const STATES: State[] = ['all', 'active', 'invited', 'stopped'];
const TOOL = 'flex size-8 items-center justify-center rounded-lg border border-input text-muted-foreground hover:bg-accent hover:text-strong disabled:opacity-40';
const stateOf = (p: Person) => (p.invited ? 'invited' : p.active ? 'active' : 'stopped');

export default function TeamPage() {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const { can } = useAccess();
  const phone = usePhone();
  const [view, setView] = useState<View>('chart');
  const [state, setState] = useState<State>('all');
  const [dept, setDept] = useState('');
  const [query, setQuery] = useState('');
  const [zoom, setZoom] = useState(0);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const onZoom = useCallback((next: number) => setZoom(next), []);
  const depts = [...new Set(people.map((p) => p.dept))];
  const inDept = people.filter((p) => !dept || p.dept === dept);
  const match = (p: Person) => (!dept || p.dept === dept) && (state === 'all' || stateOf(p) === state) && `${p.name} ${p.title} ${p.dept}`.toLowerCase().includes(query.trim().toLowerCase());
  const filtering = state !== 'all' || Boolean(dept) || Boolean(query.trim());
  const reset = (then: () => void) => { then(); setClosed(new Set()); };
  const toggle = (id: string) => { const next = new Set(closed); if (!next.delete(id)) next.add(id); setClosed(next); };
  const step = (by: number) => setZoom(Math.min(ZOOM.max, Math.max(ZOOM.min, Math.round((zoom + by) * 10) / 10)));
  const switcher = (
    <div role="group" aria-label={t('org.view')} className="flex shrink-0 rounded-[10px] border border-input bg-muted p-0.5">
      {(['chart', 'list'] as View[]).map((id) => <button key={id} type="button" aria-pressed={view === id} onClick={() => crossFade(() => setView(id))} className={cn('h-7 rounded-lg px-3 text-[13px]', view === id ? 'bg-accent text-primary-text' : 'text-muted-foreground hover:text-strong')}>{t(`org.${id}`)}</button>)}
    </div>
  );
  const chips = <StatusChips<State> label={t('org.state')} value={state} onChange={(next) => reset(() => setState(next))} chips={STATES.map((id) => ({ value: id, label: id === 'all' ? t('org.all') : t(`people.state.${id}`), count: id === 'all' ? inDept.length : inDept.filter((p) => stateOf(p) === id).length }))} />;
  const byDept = <select aria-label={t('org.dept')} value={dept} onChange={(e) => reset(() => setDept(e.target.value))} className={cn(FILTER_CONTROL, 'max-w-[170px] max-md:h-10')}><option value="">{t('org.allDepts')}</option>{depts.map((d) => <option key={d}>{d}</option>)}</select>;
  const search = <SearchFilter label={t('smart.search')} placeholder={t('org.find')} value={query} onChange={(v) => reset(() => setQuery(v))} className="md:max-w-[200px]" />;
  const create = can('people.edit') ? <Button size="sm" className="h-8" aria-haspopup="dialog" onClick={() => openSheet('personForm', 'new', t('people.new'))}><Plus aria-hidden />{t('people.new')}</Button> : null;

  if (view === 'chart' && phone) {
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center gap-1.5">{switcher}<div className="min-w-0 flex-1">{chips}</div></div>
        <div className="flex items-center gap-1.5">{search}{byDept}</div>
        <PeopleTree closed={closed} onToggle={toggle} filtering={filtering} match={match} />
        <span aria-hidden className="h-12" />
        <PhoneAction>{create}</PhoneAction>
      </div>
    );
  }
  if (view === 'chart') {
    const leaders = people.filter((p) => p.level > 0 && people.some((x) => x.boss === p.id)).map((p) => p.id);
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-1.5">
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {switcher}
          <div className="min-w-0 max-w-full flex-[1_1_360px]">{chips}</div>
          {byDept}
          {search}
          <Button size="sm" variant="outline" className="h-8" onClick={() => setClosed(closed.size ? new Set() : new Set(leaders))}>
            <span className="grid"><span className={cn('[grid-area:1/1]', !closed.size && 'invisible')}>{t('org.openAll')}</span><span className={cn('[grid-area:1/1]', closed.size && 'invisible')}>{t('org.closeAll')}</span></span>
          </Button>
          <div className="flex items-center gap-1">
            <button type="button" aria-label={t('org.zoomOut')} title={t('org.zoomOut')} disabled={zoom <= ZOOM.min} onClick={() => step(-0.1)} className={TOOL}><Minus className="size-4" aria-hidden /></button>
            <bdi className="w-10 text-center text-[13px] tabular-nums text-muted-foreground">{Math.round((zoom || 1) * 100)}%</bdi>
            <button type="button" aria-label={t('org.zoomIn')} title={t('org.zoomIn')} disabled={zoom >= ZOOM.max} onClick={() => step(0.1)} className={TOOL}><Plus className="size-4" aria-hidden /></button>
            <button type="button" aria-label={t('org.fit')} title={t('org.fit')} onClick={() => setZoom(0)} className={TOOL}><Maximize className="size-4" aria-hidden /></button>
          </div>
          {create}
        </div>
        <OrgChart zoom={zoom} onZoom={onZoom} closed={closed} onToggle={toggle} filtering={filtering} match={match} />
      </div>
    );
  }
  return (
    <SmartTable<Person>
      id="team"
      rows={inDept.filter((p) => state === 'all' || stateOf(p) === state)}
      rowKey={(p) => p.id}
      onOpen={(p) => openSheet('person', p.id, p.name)}
      sort={{ id: 'name', dir: 'ASC' }}
      group="none"
      emptyText={t('org.empty')}
      lead={<div className="flex items-center gap-1.5">{switcher}<div className="min-w-0 flex-1">{chips}</div></div>}
      filters={byDept}
      action={create}
      groups={[
        { id: 'dept', label: t('org.dept'), of: (p) => ({ rank: depts.indexOf(p.dept), label: p.dept }) },
        { id: 'boss', label: t('people.boss'), of: (p) => ({ rank: p.boss ? 1 : 0, label: p.boss ? nameOf(p.boss) : t('people.top') }) },
      ]}
      columns={[
        { id: 'name', label: t('people.name'), value: (p) => p.name, cell: (p) => <span className="flex items-center gap-2"><PersonFace person={p} /><span className="flex flex-col"><span className="font-medium text-strong">{p.name}</span><span className="text-xs text-muted-foreground">{p.title}</span></span></span> },
        { id: 'state', label: t('org.state'), card: 'badge', value: (p) => t(`people.state.${stateOf(p)}`), cell: (p) => <PersonBadge person={p} /> },
        { id: 'phone', label: t('people.phone'), card: 'contact', sortable: false, value: (p) => p.phone, cell: (p) => <PhoneLinks phone={p.phone} /> },
        { id: 'dept', label: t('org.dept'), value: (p) => p.dept, cell: (p) => p.dept },
        { id: 'boss', label: t('people.boss'), value: (p) => (p.boss ? nameOf(p.boss) : ''), cell: (p) => <PersonLink id={p.boss} empty={t('people.top')} /> },
        { id: 'code', label: t('people.code'), value: (p) => Number(p.code), cell: (p) => <bdi className="tabular-nums">{p.code}</bdi> },
        { id: 'joined', label: t('people.joined'), value: (p) => p.joined, cell: (p) => <bdi>{formatDate(p.joined)}</bdi> },
      ]}
      actions={(p) => <PersonMenu person={p} />}
    />
  );
}
