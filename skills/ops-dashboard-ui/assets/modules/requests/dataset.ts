import i18n from '@/i18n';
import { getPeople, nameOf } from '@/app/directory';
import { defineSet, type ImportTarget } from '@/app/datasets';
import { cleanPhone, parseNumber } from '@/lib/parseNumber';
import { allRequests, createRequest, patchRequest, quoteTotal } from './store';
import { CHANNELS, CITIES, SERVICES, tierOf, type ServiceRequest } from './types';

const t = (key: string) => i18n.t(`requests.${key}`);
const day = (at: number | null) => (at === null ? null : new Date(at));

export const requestSet = defineSet<ServiceRequest>({
  id: 'requests', titleKey: 'requests.title', whatKey: 'requests.data.what', date: 'created', rows: allRequests,
  columns: [
    { id: 'id', labelKey: 'dataIo.number', of: (r) => r.id },
    { id: 'name', labelKey: 'requests.customer', of: (r) => r.name },
    { id: 'phone', labelKey: 'people.phone', of: (r) => r.phone },
    { id: 'stage', labelKey: 'requests.stageTitle', kind: 'pick', of: (r) => t(`stage.${r.stage}`) },
    { id: 'owner', labelKey: 'requests.owner', kind: 'pick', of: (r) => (r.owner ? nameOf(r.owner) : '') },
    { id: 'channel', labelKey: 'requests.channelTitle', kind: 'pick', of: (r) => t(`channel.${r.channel}`) },
    { id: 'budget', labelKey: 'requests.budget', kind: 'number', of: (r) => r.budget },
    { id: 'created', labelKey: 'requests.created', kind: 'date', of: (r) => day(r.created) },
    { id: 'priority', labelKey: 'requests.priorityTitle', kind: 'pick', off: true, of: (r) => t(`priority.${r.priority}`) },
    { id: 'tier', labelKey: 'requests.tierTitle', kind: 'pick', off: true, of: (r) => t(`tier.${tierOf(r.score)}`) },
    { id: 'city', labelKey: 'requests.cityTitle', kind: 'pick', off: true, of: (r) => t(`city.${r.city}`) },
    { id: 'services', labelKey: 'requests.serviceTitle', off: true, of: (r) => r.services.map((x) => t(`service.${x}`)).join(t('comma')) },
    { id: 'due', labelKey: 'requests.due', kind: 'date', off: true, of: (r) => day(r.due) },
    { id: 'quotes', labelKey: 'requests.data.quoteCount', groupKey: 'requests.data.quotes', kind: 'number', off: true, of: (r) => r.quotes.length },
    { id: 'quote', labelKey: 'requests.data.quoteTotal', groupKey: 'requests.data.quotes', kind: 'number', off: true, of: (r) => (r.quotes[0] ? quoteTotal(r.quotes[0]) : null) },
  ],
});

const tail = (value = '') => (cleanPhone(value) ?? '').replace(/\D/g, '').slice(-9);
const find = (phone = '') => (tail(phone) ? allRequests().find((r) => tail(r.phone) === tail(phone)) : undefined);
const pick = <T extends string>(ids: readonly T[], group: string, value: string | undefined, fallback: T): T => ids.find((id) => [id, t(`${group}.${id}`)].some((x) => x.toLowerCase() === value?.trim().toLowerCase())) ?? fallback;

export const requestTarget: ImportTarget = {
  id: 'requests', titleKey: 'requests.title', whatKey: 'requests.data.what', againKey: 'requests.data.again',
  fields: [
    { id: 'name', labelKey: 'requests.customer', required: true, names: ['name', 'full name', 'client', 'الاسم', 'اسم العميل'] },
    { id: 'phone', labelKey: 'people.phone', required: true, names: ['mobile', 'tel', 'whatsapp', 'رقم الهاتف', 'الموبايل', 'رقم الموبايل', 'الجوال', 'واتساب'] },
    { id: 'city', labelKey: 'requests.cityTitle', names: ['area', 'المنطقة'] },
    { id: 'service', labelKey: 'requests.serviceTitle', names: ['type', 'نوع الخدمة'] },
    { id: 'budget', labelKey: 'requests.budget', names: ['price', 'amount', 'السعر', 'المبلغ'] },
    { id: 'channel', labelKey: 'requests.channelTitle', names: ['source', 'المصدر'] },
  ],
  sample: ['Amira Lotfy', '01012345678', 'Cairo', 'Plumbing', '4500', 'Phone'],
  places: [{ id: 'pool', titleKey: 'requests.data.pool', hintKey: 'requests.data.poolHint' }, { id: 'turn', titleKey: 'requests.data.turn', hintKey: 'requests.data.turnHint' }],
  check: (v) => [v.name?.trim() ? '' : t('wrong.name'), cleanPhone(v.phone ?? '') ? '' : t('data.brokenPhone'), v.budget?.trim() && parseNumber(v.budget) === null ? t('data.badBudget') : ''].filter(Boolean),
  keyOf: (v) => tail(v.phone),
  twinOf: (v) => find(v.phone)?.name ?? null,
  save: (v, { again, place, index }) => {
    const budget = parseNumber(v.budget ?? '');
    const old = again ? find(v.phone) : undefined;
    if (old) return patchRequest(old.id, { name: v.name!.trim().slice(0, 80), budget: budget ?? old.budget }, 'edited');
    const row = createRequest({ name: v.name!.trim().slice(0, 80), phone: cleanPhone(v.phone!)!, channel: pick(CHANNELS, 'channel', v.channel, 'website'), city: pick(CITIES, 'city', v.city, CITIES[0]!), services: [pick(SERVICES, 'service', v.service, SERVICES[0]!)], priority: 'normal', budget, deposit: null });
    const turn = getPeople().filter((p) => p.level === 3 && p.active && !p.invited);
    if (place === 'turn' && turn.length) patchRequest(row.id, { owner: turn[index % turn.length]!.id }, 'assigned');
  },
};
