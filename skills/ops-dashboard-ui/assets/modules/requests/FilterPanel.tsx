import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useDirectory } from '@/app/directory';
import { MoreFilters } from '@/components/filters';
import { Field, FIELD_CLASS, MultiChips } from '@/components/page';
import { RANGES, type Filters } from './filters';
import { chiefsOf } from './store';
import { CHANNELS, CITIES, PRIORITIES, SERVICES, TIERS, type ServiceRequest } from './types';

export function FilterPanel({ rows, filters, count, onChange, before }: { rows: ServiceRequest[]; filters: Filters; count: number; onChange: (next: Filters) => void; before?: ReactNode }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const owners = people.filter((p) => rows.some((r) => r.owner === p.id));
  const leads = people.filter((p) => p.level === 2 && owners.some((o) => chiefsOf(o.id).includes(p.id)));
  const select = (key: string, label: string, options: Array<[string, string]>, wide = false) => (
    <Field label={label} className={wide ? 'col-span-2' : undefined}>
      <select id={`rf-${key}`} className={FIELD_CLASS} value={filters[key]} onChange={(e) => onChange({ [key]: e.target.value })}>
        <option value="">{t('requests.all')}</option>
        {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </Field>
  );
  const many = (key: string, label: string, values: string[]) => (
    <div className="col-span-2">
      <MultiChips label={label} value={filters[key] ? filters[key].split(',') : []} onChange={(next) => onChange({ [key]: next.join(',') })} options={values.map((value) => ({ value, label: t(`requests.${key}.${value}`) }))} />
    </div>
  );
  const pair = (label: string, first: ReactNode, second: ReactNode) => (
    <div role="group" aria-label={label} className="col-span-2 flex flex-col gap-0.75">
      <span className="text-[13px] font-medium text-muted-foreground">{label}</span>
      <span className="grid grid-cols-2 gap-2">{first}{second}</span>
    </div>
  );
  const input = (key: string, type: 'number' | 'date', edge: 'from' | 'to') => <input id={`rf-${key}`} type={type} aria-label={t(`filters.${edge}`)} placeholder={t(`filters.${edge}`)} min={type === 'number' ? 0 : undefined} className={FIELD_CLASS} value={filters[key]} onChange={(e) => onChange({ [key]: e.target.value })} />;
  return (
    <MoreFilters label={t('requests.filter')} activeCount={count} width={440}>
      <div className="grid grid-cols-2 gap-2 p-0.5 sm:max-h-[62dvh] sm:overflow-y-auto">
        {before}
        {select('team', t('requests.team'), leads.map((p) => [p.id, p.name]))}
        <Field label={t('requests.owner')}>
          <select id="rf-owner" className={FIELD_CLASS} value={filters.owner} onChange={(e) => onChange({ owner: e.target.value })}>
            <option value="">{t('requests.all')}</option>
            <option value="none">{t('people.unassigned')}</option>
            {leads.map((lead) => <optgroup key={lead.id} label={lead.name}>{owners.filter((o) => chiefsOf(o.id).includes(lead.id)).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</optgroup>)}
          </select>
        </Field>
        {select('channel', t('requests.channelTitle'), CHANNELS.map((x) => [x, t(`requests.channel.${x}`)]))}
        {select('priority', t('requests.priorityTitle'), PRIORITIES.map((x) => [x, t(`requests.priority.${x}`)]))}
        {select('tier', t('requests.tierTitle'), TIERS.map((x) => [x, t(`requests.tier.${x}`)]), true)}
        {many('city', t('requests.cityTitle'), CITIES)}
        {many('service', t('requests.serviceTitle'), SERVICES)}
        {RANGES.map((key) => <div key={key} className="contents">{pair(t(`requests.${key}`), input(`${key}Min`, 'number', 'from'), input(`${key}Max`, 'number', 'to'))}</div>)}
        {pair(t('requests.created'), input('from', 'date', 'from'), input('to', 'date', 'to'))}
      </div>
    </MoreFilters>
  );
}
