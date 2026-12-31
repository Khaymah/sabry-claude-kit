import { me } from '@/app/directory';
import { moveToTrash, whenRestored } from '@/app/trash';
import { DAY, HOUR, say } from '@/lib/sample';
import { createStore, newId } from '@/lib/store';

export interface DocumentVersion {
  version: number;
  at: number;
  by: string;
  text: string;
}

export interface MarkdownDocument {
  id: string;
  name: string;
  versions: DocumentVersion[];
}

const NOW = Date.now();
const FIRST = say(
  '# Handover checklist\n\n- State: not started. Waiting for the customer to confirm the **address**.\n- Payments go through `cash` only.\n- The technician calls an hour before the visit.\n\n## Next\n1. Send the quote.\n2. Try it on a test order.\n\n| Item | State |\n|---|---|\n| Contract | waiting |\n',
  '# قائمة التسليم\n\n- الحالة: لم تبدأ. ننتظر أن يؤكد العميل **العنوان**.\n- الدفع عبر `cash` فقط.\n- يتصل الفني قبل الزيارة بساعة.\n\n## التالي\n1. إرسال عرض السعر.\n2. التجربة على طلب اختباري.\n\n| البند | الحالة |\n|---|---|\n| العقد | قيد الانتظار |\n',
);
const SECOND = say(
  '# Handover checklist\n\n- State: **the first visit is done**. Waiting for the customer to confirm the **address**.\n- The technician calls an hour before the visit.\n\n## Next\n1. Send the quote.\n2. Try it on a real order.\n3. Ask for a review after `7` days.\n\n| Item | State |\n|---|---|\n| Contract | signed |\n',
  '# قائمة التسليم\n\n- الحالة: **تمت الزيارة الأولى**. ننتظر أن يؤكد العميل **العنوان**.\n- يتصل الفني قبل الزيارة بساعة.\n\n## التالي\n1. إرسال عرض السعر.\n2. التجربة على طلب حقيقي.\n3. طلب تقييم بعد `7` أيام.\n\n| البند | الحالة |\n|---|---|\n| العقد | موقّع |\n',
);
const NOTES = say('# Weekly notes\n\n> Keep each point to one line.\n\n- [x] Prices reviewed\n- [ ] Van booked\n', '# ملاحظات الأسبوع\n\n> سطر واحد لكل نقطة.\n\n- [x] مراجعة الأسعار\n- [ ] حجز السيارة\n');

const store = createStore<{ documents: MarkdownDocument[] }>({
  documents: [
    { id: 'D1', name: say('Handover checklist', 'قائمة التسليم'), versions: [{ version: 2, at: NOW - 3 * HOUR, by: 'u2', text: SECOND }, { version: 1, at: NOW - 6 * DAY, by: 'u1', text: FIRST }] },
    { id: 'D2', name: say('Weekly notes', 'ملاحظات الأسبوع'), versions: [{ version: 1, at: NOW - 2 * DAY, by: 'u3', text: NOTES }] },
  ],
}, { name: 'documents' });

export const useDocuments = () => store.use().documents;
export const latest = (document: MarkdownDocument) => document.versions[0]!;

export function saveDocument(id: string | null, name: string, text: string) {
  const version = (known: DocumentVersion[]): DocumentVersion => ({ version: (known[0]?.version ?? 0) + 1, at: Date.now(), by: me().id, text });
  store.set((s) => ({
    documents: id
      ? s.documents.map((each) => (each.id === id ? { ...each, name, versions: latest(each).text === text ? each.versions : [version(each.versions), ...each.versions] } : each))
      : [{ id: newId('D'), name, versions: [version([])] }, ...s.documents],
  }));
}

export function removeDocument(document: MarkdownDocument): () => void {
  store.set((s) => ({ documents: s.documents.filter((each) => each.id !== document.id) }));
  return moveToTrash('document', [{ name: document.name, data: document }]);
}
whenRestored<MarkdownDocument>('document', (document) => store.set((s) => ({ documents: [document, ...s.documents] })));
