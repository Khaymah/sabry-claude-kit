import { getPeople, me } from '@/app/directory';
import { moveToTrash, whenRestored } from '@/app/trash';
import { DAY, HOUR, MIN, say } from '@/lib/sample';
import { createStore } from '@/lib/store';
import { CHANNELS, CITIES, SERVICES, type EventKey, type Priority, type Quote, type RequestEvent, type ServiceRequest, type Stage } from './types';

const NAMES: Array<[string, string]> = [['Amira Lotfy', 'أميرة لطفي'], ['Bassem Halim', 'باسم حليم'], ['Cyrine Fathy', 'سيرين فتحي'], ['Emad Zaki', 'عماد زكي'], ['Ghada Mounir', 'غادة منير'], ['Hatem Saber', 'حاتم صابر'], ['Iman Khalil', 'إيمان خليل'], ['Kareem Nassar', 'كريم نصار'], ['Lobna Adly', 'لبنى عدلي'], ['Maged Tawfik', 'ماجد توفيق'], ['Nadine Helmy', 'نادين حلمي'], ['Osama Rashad', 'أسامة رشاد']];
const PATTERN: Stage[] = ['new', 'contacted', 'visit', 'quoted', 'new', 'approved', 'contacted', 'closed', 'visit', 'cancelled'];
const OWNERS = ['u8', 'u9', 'u10', 'u11', 'u13', 'u14'];
const NOW = Date.now();
const START = 8 * 60 * MIN;

function seed(i: number): ServiceRequest {
  const stage = PATTERN[i % PATTERN.length]!;
  const owner = stage === 'new' && i % 4 === 0 ? null : OWNERS[i % OWNERS.length]!;
  const created = NOW - ((i * 0.8 + 0.2) * DAY + (i % 7) * HOUR);
  const open = !['closed', 'cancelled'].includes(stage);
  const who = owner ?? 'u7';
  const events: RequestEvent[] = [{ at: created, who: 'u13', key: 'created' }];
  if (owner) events.unshift({ at: created + START, who: 'u5', key: 'assigned' });
  if (stage !== 'new') events.unshift({ at: created + START + HOUR, who, key: i % 5 === 1 ? 'noAnswer' : 'called' });
  if (['visit', 'quoted', 'approved', 'closed'].includes(stage)) events.unshift({ at: created + DAY, who, key: 'visitSet' });
  if (stage === 'closed' || stage === 'cancelled') events.unshift({ at: created + 2 * DAY, who, key: stage });
  const services = [SERVICES[(i * 7 + Math.floor(i / 4)) % SERVICES.length]!, ...(i % 3 === 0 ? [SERVICES[(i + 2) % SERVICES.length]!] : [])];
  const quotes: Quote[] = ['quoted', 'approved', 'closed'].includes(stage) ? [{ id: `Q${200 + i}`, at: created + DAY, by: who, items: [{ label: say('Labour', 'أجر العمل'), count: 2 + (i % 4), price: 350 }, { label: say('Spare parts', 'قطع غيار'), count: 1, price: 900 + (i % 6) * 250 }], discount: i % 2 ? 5 : 0 }] : [];
  return {
    id: String(2001 + i), name: say(...NAMES[i % NAMES.length]!), phone: `+20 11${20_304_050 + i * 90_127}`, channel: CHANNELS[(i * 5 + 1) % CHANNELS.length]!, stage, owner, city: CITIES[(i * 5 + Math.floor(i / 6)) % CITIES.length]!, services,
    priority: i % 6 === 0 ? 'high' : i % 4 === 1 ? 'low' : 'normal', score: (i * 37) % 100, budget: i % 5 === 4 ? null : 1500 + ((i * 1370) % 24_000), deposit: i % 3 === 1 ? 500 + ((i * 210) % 3000) : null, created,
    due: open ? NOW + ((i % 9) - 2) * 9 * HOUR : null, last: stage === 'new' ? null : events[0]!.at, missed: i % 5 === 1 && stage === 'contacted' ? 2 : 0, events, notes: [], quotes,
  };
}

const store = createStore<{ rows: ServiceRequest[] }>({ rows: Array.from({ length: 64 }, (_, i) => seed(i)) }, { name: 'requests' });

export const useRequests = () => store.use().rows;
export const allRequests = () => store.get().rows;
export const findRequest = (id: string) => store.get().rows.find((r) => r.id === id);

const log = (key: EventKey, note?: string): RequestEvent => ({ at: Date.now(), who: me().id, key, ...(note ? { note } : {}) });

export function patchRequest(ids: string | string[], change: Partial<ServiceRequest>, key?: EventKey, note?: string) {
  const wanted = new Set([ids].flat());
  const event = key ? [log(key, note)] : [];
  store.set((s) => ({ rows: s.rows.map((r) => (wanted.has(r.id) ? { ...r, ...change, last: key ? Date.now() : r.last, events: [...event, ...r.events] } : r)) }));
}

export interface RequestInput { name: string; phone: string; channel: ServiceRequest['channel']; city: string; services: string[]; priority: Priority; budget: number | null; deposit: number | null }

export function createRequest(input: RequestInput): ServiceRequest {
  const id = String(Math.max(2000, ...store.get().rows.map((r) => Number(r.id))) + 1);
  const row: ServiceRequest = { ...input, id, stage: 'new', owner: null, score: 40, created: Date.now(), due: Date.now() + DAY, last: null, missed: 0, events: [log('created')], notes: [], quotes: [] };
  store.set((s) => ({ rows: [row, ...s.rows] }));
  return row;
}

export function removeRequests(ids: string[]): () => void {
  const gone = store.get().rows.filter((r) => ids.includes(r.id));
  store.set((s) => ({ rows: s.rows.filter((r) => !ids.includes(r.id)) }));
  return moveToTrash('request', gone.map((data) => ({ name: data.name, note: `#${data.id}`, data })));
}
whenRestored<ServiceRequest>('request', (row) => store.set((s) => ({ rows: [row, ...s.rows].sort((a, b) => b.created - a.created) })));

export const addNote = (id: string, text: string) => store.set((s) => ({ rows: s.rows.map((r) => (r.id === id ? { ...r, notes: [{ at: Date.now(), text }, ...r.notes] } : r)) }));

export function addQuote(id: string, input: Omit<Quote, 'id' | 'at' | 'by'>): string {
  const quote: Quote = { ...input, id: `Q${Math.max(199, ...store.get().rows.flatMap((r) => r.quotes.map((q) => Number(q.id.slice(1))))) + 1}`, at: Date.now(), by: me().id };
  patchRequest(id, { stage: 'quoted', quotes: [quote, ...(findRequest(id)?.quotes ?? [])] }, 'quoted', quote.id);
  return quote.id;
}

export const quoteTotal = (q: Pick<Quote, 'items' | 'discount'>) => Math.round(q.items.reduce((sum, x) => sum + x.count * x.price, 0) * (1 - q.discount / 100));
export const chiefsOf = (owner: string | null): string[] => {
  const boss = getPeople().find((p) => p.id === owner)?.boss;
  return boss ? [boss, ...chiefsOf(boss)] : [];
};
