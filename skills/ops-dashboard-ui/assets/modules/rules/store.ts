import { me, type Person } from '@/app/directory';
import { moveToTrash, whenRestored } from '@/app/trash';
import { DAY, say } from '@/lib/sample';
import { createStore, newId } from '@/lib/store';
import { nextVersion, type Rule, type RuleInput } from './versions';

const NOW = Date.now();
const seed = (id: string, at: number, version: number, input: RuleInput, acks: Rule['acks'] = {}): Rule => ({ ...input, id, state: version ? 'live' : 'draft', version, at: NOW - at * DAY, by: 'u1', acks, history: Array.from({ length: version }, (_, i) => ({ version: version - i, at: NOW - (at + i * 40) * DAY, by: 'u1', note: i === version - 1 ? say('First version', 'أول نسخة') : say('Clearer steps', 'توضيح الخطوات') })) });

const store = createStore<{ rules: Rule[]; values: Record<string, string> }>({
  values: { [say('answer time', 'مهلة الرد')]: say('2 hours', 'ساعتان'), [say('leave notice', 'مهلة طلب الإجازة')]: say('3 days', '3 أيام'), [say('work day', 'ساعات العمل')]: say('8 hours', '8 ساعات') },
  rules: [
    seed('L1', 12, 2, { title: say('Answering customers', 'الرد على العملاء'), depts: [], ack: true, blocks: [
      { id: 'b1', kind: 'text', text: say('Every request is answered within {answer time} of its arrival, whoever receives it.', 'يُرد على كل طلب خلال {مهلة الرد} من وصوله، أيًا كان من يستقبله.') },
      { id: 'b2', kind: 'list', items: [say('Start with the name of the customer.', 'ابدأ باسم العميل.'), say('Repeat what they asked for in your own words.', 'أعد ما طلبه بكلماتك.'), say('Record the result right after the call.', 'سجّل النتيجة بعد المكالمة مباشرة.')] },
      { id: 'b3', kind: 'note', text: say('Never promise a date before checking the calendar.', 'لا تعد بموعد قبل مراجعة التقويم.') },
    ] }, { u1: 2, u2: 2, u5: 2, u8: 1 }),
    seed('L2', 40, 1, { title: say('Attendance and leave', 'الحضور والإجازات'), depts: [], ack: true, blocks: [
      { id: 'b1', kind: 'text', text: say('The work day is {work day}. Ask for leave {leave notice} before it starts.', 'مدة العمل اليومية {ساعات العمل}. اطلب الإجازة قبل موعدها بـ{مهلة طلب الإجازة}.') },
      { id: 'b2', kind: 'table', head: [say('Leave', 'الإجازة'), say('Days a year', 'الأيام في السنة')], rows: [[say('Annual', 'اعتيادية'), '21'], [say('Casual', 'عارضة'), '6'], [say('Sick', 'مرضية'), say('By report', 'بتقرير')]] },
    ] }, { u1: 1, u3: 1 }),
    seed('L3', 5, 1, { title: say('Safety on site', 'السلامة في الموقع'), depts: [say('Field service', 'الخدمة الميدانية')], ack: true, blocks: [{ id: 'b1', kind: 'list', items: [say('Cut the power before opening any panel.', 'افصل الكهرباء قبل فتح أي لوحة.'), say('Wear gloves and safety shoes.', 'ارتدِ القفاز وحذاء السلامة.')] }] }),
    seed('L4', 1, 0, { title: say('Using company cars', 'استخدام سيارات الشركة'), depts: [], ack: false, blocks: [{ id: 'b1', kind: 'text', text: say('Draft: who may use a car, and how to book it.', 'مسودة: من يحق له استخدام السيارة، وكيف يحجزها.') }] }),
  ],
}, { name: 'rules' });

export const useRules = store.use;
export const seesRule = (rule: Rule, person: Person, edits: boolean) => edits || (rule.state === 'live' && (!rule.depts.length || rule.depts.includes(person.dept)));
export const audienceOf = (rule: Rule, people: Person[]) => people.filter((p) => p.active && !p.invited && (!rule.depts.length || rule.depts.includes(p.dept)));
export const needsAck = (rule: Rule, person: Person) => rule.state === 'live' && rule.ack && (!rule.depts.length || rule.depts.includes(person.dept)) && rule.acks[person.id] !== rule.version;

export function saveRule(id: string | null, input: RuleInput, publish: boolean, note = '', again = true): string {
  const old = store.get().rules.find((r) => r.id === id) ?? null;
  const rule = nextVersion(old, input, { publish, note: note || (old?.version ? say('Edited', 'تعديل') : say('First version', 'أول نسخة')), again, by: me().id, at: Date.now(), id: newId('L') });
  store.set((s) => ({ rules: old ? s.rules.map((r) => (r.id === old.id ? rule : r)) : [...s.rules, rule] }));
  return rule.id;
}
export const orderRules = (ids: string[]) => store.set((s) => {
  const moved = ids.map((id) => s.rules.find((r) => r.id === id)!);
  let at = 0;
  return { rules: s.rules.map((r) => (ids.includes(r.id) ? moved[(at += 1) - 1]! : r)) };
});
export const hideRule = (id: string) => store.set((s) => ({ rules: s.rules.map((r) => (r.id === id ? { ...r, state: 'draft' } : r)) }));
export const agree = (id: string) => store.set((s) => ({ rules: s.rules.map((r) => (r.id === id ? { ...r, acks: { ...r.acks, [me().id]: r.version } } : r)) }));
export function removeRule(rule: Rule): () => void {
  store.set((s) => ({ rules: s.rules.filter((r) => r.id !== rule.id) }));
  return moveToTrash('rule', [{ name: rule.title, data: rule }]);
}
whenRestored<Rule>('rule', (rule) => store.set((s) => ({ rules: [...s.rules, rule] })));
