import { say } from '@/lib/sample';

export interface Faq { id: string; topic: string; q: string; a: string[]; page?: string }
export type ChangeKind = 'new' | 'better' | 'fix';
export interface Release { version: string; at: string; title: string; changes: Array<{ kind: ChangeKind; text: string; page?: string }> }

const START = say('Getting started', 'البداية');
const LISTS = say('Lists', 'القوائم');
const ACCOUNT = say('Your account', 'حسابك');

export const FAQS: Faq[] = [
  { id: 'q1', topic: START, q: say('Where do I start my day?', 'من أين أبدأ يومي؟'), a: [say('Open the overview: what needs action comes first, and every number opens its own list.', 'افتح النظرة العامة: يظهر المطلوب أولًا، وكل رقم يفتح قائمته.')], page: '/' },
  { id: 'q2', topic: START, q: say('Can I work from my phone?', 'هل يمكنني العمل من الهاتف؟'), a: [say('Yes. Tables turn into cards, and the main button stays at the bottom of the screen.', 'نعم. تتحول الجداول إلى بطاقات، ويبقى الزر الرئيسي أسفل الشاشة.')] },
  { id: 'q3', topic: LISTS, q: say('How do I choose which columns I see?', 'كيف أختار الأعمدة التي أراها؟'), a: [say('Press “Columns” above the table. Drag to reorder, and untick what you do not need.', 'اضغط «الأعمدة» أعلى الجدول. اسحب لتغيير الترتيب، وألغِ اختيار ما لا تحتاج إليه.'), say('Your choice is saved for you only.', 'يُحفظ اختيارك لك وحدك.')], page: '/requests' },
  { id: 'q4', topic: LISTS, q: say('How do I use several filters together?', 'كيف أستخدم عدة فلاتر معًا؟'), a: [say('Open “Filter” and choose what you want. Different filters must all match; several choices inside one filter mean any of them.', 'افتح «فلتر» واختر ما تريد. يجب أن تتحقق كل الفلاتر معًا، أما عدة اختيارات داخل الفلتر الواحد فيكفي تحقق أحدها.')], page: '/requests' },
  { id: 'q5', topic: LISTS, q: say('I deleted something by mistake', 'حذفت شيئًا بالخطأ'), a: [say('Press “Undo” right away, or restore it from the trash within 30 days.', 'اضغط «تراجع» مباشرة، أو استعده من السلة خلال 30 يومًا.')], page: '/trash' },
  { id: 'q6', topic: ACCOUNT, q: say('How do I change the colour, the font or the density?', 'كيف أغيّر اللون أو الخط أو كثافة الجداول؟'), a: [say('From “Settings” at the bottom of the menu. Every change applies at once.', 'من «الإعدادات» أسفل القائمة. يُطبق كل تغيير فورًا.')] },
];

export const RELEASES: Release[] = [
  { version: '1.2', at: '2026-12-20', title: say('Work together', 'العمل معًا'), changes: [
    { kind: 'new', text: say('See who is with you and what they are editing.', 'اعرف من معك وما الذي يعدّله.') },
    { kind: 'better', text: say('Reordering columns moves them smoothly.', 'أصبح تغيير ترتيب الأعمدة بحركة سلسة.'), page: '/requests' },
  ] },
  { version: '1.1', at: '2026-11-28', title: say('Import and export', 'الاستيراد والتصدير'), changes: [
    { kind: 'new', text: say('Export any columns with any filters, and save it as a template.', 'صدّر أي أعمدة بأي فلاتر، واحفظها كقالب.'), page: '/data' },
    { kind: 'fix', text: say('Phone numbers keep their leading zero in Excel.', 'تحتفظ أرقام الهواتف بالصفر الأول في Excel.') },
  ] },
  { version: '1.0', at: '2026-10-15', title: say('First release', 'الإصدار الأول'), changes: [{ kind: 'new', text: say('Requests, calendar and team.', 'الطلبات والتقويم والفريق.') }] },
];
