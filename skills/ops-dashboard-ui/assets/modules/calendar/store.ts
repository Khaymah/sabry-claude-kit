import { me, useMe } from '@/app/directory';
import { DAY, HOUR, say } from '@/lib/sample';
import { createStore, newId } from '@/lib/store';
import { dayStart } from './days';

export interface CalendarEvent { id: string; kind: 'reminder' | 'meeting'; text: string; at: number; allDay: boolean; place?: string; owner: string; done: boolean }

const TODAY = dayStart(Date.now());
const MEETINGS: Array<[string, string]> = [['Amira Lotfy', 'أميرة لطفي'], ['Emad Zaki', 'عماد زكي'], ['Lobna Adly', 'لبنى عدلي'], ['Maged Tawfik', 'ماجد توفيق'], ['Nadine Helmy', 'نادين حلمي']];
const store = createStore<{ events: CalendarEvent[] }>({
  events: [
    { id: 'e1', kind: 'reminder', text: say('Send the weekly report', 'إرسال التقرير الأسبوعي'), at: TODAY, allDay: true, owner: 'u1', done: false },
    { id: 'e2', kind: 'reminder', text: say('Review the new prices', 'مراجعة الأسعار الجديدة'), at: TODAY + 2 * DAY + 11 * HOUR, allDay: false, owner: 'u1', done: false },
    ...Array.from({ length: 16 }, (_, i): CalendarEvent => ({ id: `m${i}`, kind: 'meeting', text: say(...MEETINGS[i % MEETINGS.length]!), at: dayStart(TODAY + (i * 2 - 9) * DAY + 2 * HOUR) + (10 + (i % 7)) * HOUR, allDay: false, place: i % 2 ? say('At the office', 'في المكتب') : say('On site', 'في الموقع'), owner: 'u1', done: i < 4 })),
  ],
}, { name: 'calendar' });

export function useMyEvents(): CalendarEvent[] {
  const { events } = store.use();
  const self = useMe();
  return events.filter((e) => e.owner === self.id).sort((a, b) => a.at - b.at);
}

export const saveEvent = (id: string | null, input: Omit<CalendarEvent, 'id' | 'owner' | 'done'>) =>
  store.set((s) => ({ events: id ? s.events.map((e) => (e.id === id ? { ...e, ...input } : e)) : [...s.events, { ...input, id: newId('e'), owner: me().id, done: false }] }));
export const setDone = (id: string, done: boolean) => store.set((s) => ({ events: s.events.map((e) => (e.id === id ? { ...e, done } : e)) }));
export function dropEvent(id: string): () => void {
  const before = store.get().events;
  store.set({ events: before.filter((e) => e.id !== id) });
  return () => store.set((s) => ({ events: [...s.events, ...before.filter((e) => e.id === id)] }));
}
export const dueNow = (events: CalendarEvent[], now: number) => events.filter((e) => !e.done && e.kind === 'reminder' && dayStart(e.at) <= dayStart(now));
