#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const root = args.find((a, i) => !a.startsWith('--') && !(args[i - 1] ?? '').startsWith('--'));
if (!root || !existsSync(join(root, 'src'))) {
  console.error('usage: node handoff.mjs <project folder with src/> [--lang ar|en] [--name "Project"] [--out HANDOFF.md]');
  process.exit(2);
}
const ar = opt('lang', 'ar') === 'ar';
const say = (arabic, english) => (ar ? arabic : english);
const src = join(root, 'src');
const kit = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'kit', 'src');

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
const files = walk(src).filter((f) => /\.(tsx?|css)$/.test(f) && !/\.test\./.test(f)).sort();
const text = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]));
const short = (f) => relative(src, f).replaceAll('\\', '/');
const cell = (v) => String(v ?? '—').replaceAll('|', '\\|').replaceAll('\n', ' ');
const table = (head, rows) => (rows.length ? `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n')}\n` : `${say('لا يوجد.', 'None.')}\n`);
const lineOf = (body, index) => body.slice(0, index).split('\n').length;
const locate = (pattern) => {
  for (const [f, body] of text) {
    const m = pattern.exec(body);
    if (m) return `\`${short(f)}:${lineOf(body, m.index)}\``;
  }
  return null;
};
const readJson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {});
const words = readJson(join(src, 'i18n', 'locales', `${ar ? 'ar' : 'en'}.json`));
const label = (key) => key?.split('.').reduce((o, k) => o?.[k], words) ?? key;

const MOTION = [
  ['M1', say('الانتقال بين الصفحات', 'Page change'), 'crossfade, content only, 280ms cubic-bezier(0.4, 0, 0.2, 1); no View Transitions: from 0.35 in 220ms', /export function crossFade/],
  ['M2', say('تغيير الوضع داكن/فاتح', 'Dark/light change'), 'circle from the pressed point to the farthest corner, 1000ms ease-in-out', /export function revealTheme/],
  ['M3', say('ترتيب أعمدة الجدول', 'Column reorder'), 'each column slides to its new place, 380ms, moved column on top, widths unchanged', /export function useColumnSlide/],
  ['M4', say('إخفاء وإظهار عمود', 'Column hide and show'), 'the others slide 380ms, the returning column fades in', /opacity: 0 \}, \{ opacity: 1/],
  ['M5', say('ترتيب عناصر القوائم', 'List reorder'), 'rows make room 200ms in the columns menu, 240ms elsewhere; the dropped row settles in 240ms', /export function useListSlide/],
  ['M6', say('تقليب الجدول والفرز والتقسيم', 'Table paging, sort, grouping'), 'blur 4px + opacity 0.55 over 170ms, swap, back', /\.turn-body \{/],
  ['M7', say('فتح وقفل القائمة الجانبية', 'Sidebar fold'), '240px to 64px, 300ms cubic-bezier(0.32, 0.72, 0, 1); labels fade 200ms', /const timing = \{ duration: 300/],
  ['M8', say('القائمة على الموبايل', 'Phone drawer'), 'slides from the side, 200ms ease-out', /max-md:duration-200/],
  ['M9', say('علامة البند النشط', 'Active nav item'), 'the pill slides 320ms, height 200ms', /\.nav-pill \{/],
  ['M10', say('فتح وقفل الشيتات', 'Sheet in and out'), '320ms; from the side on desktop, from below on phones; scrim 300ms', /const MOTION_MS = 320/],
  ['M11', say('شيت فوق شيت', 'Stacked sheets'), 'the one below moves 34px (190px in wide), scales 3%, darkens 12%; phone 14px and 4%', /var\(--dir\) \* -34px/],
  ['M12', say('تغيير عرض الشيت', 'Sheet width'), 'width 380ms', /width 380ms/],
  ['M13', say('تبويبات', 'Tabs'), 'opacity from 0.35, 200ms', /\.tab-enter \{/],
  ['M14', say('القوائم المنسدلة', 'Popovers and menus'), 'scale 0.96 and -4px with opacity, 160ms', /\.popup \{/],
  ['M15', say('سحب بطاقة في الهيكل', 'Org card drag'), 'lift 160ms, slot 180ms, drop 280ms, return 220ms', /export function useCardDrag/],
  ['M16', say('عدّاد الأرقام', 'Counting numbers'), '700ms, cubic ease-out', /export function useCountUp/],
  ['M17', say('أشرطة الرسوم', 'Bars'), 'grow 700ms with 45ms steps, width change 420ms', /@keyframes bar-grow/],
  ['M18', say('إشعار أعلى القائمة', 'Notice above a list'), '-6px with opacity, 220ms', /@keyframes notice-enter/],
  ['M19', say('الأسئلة والصفوف القابلة للفتح', 'Expanding answers and rows'), 'grid rows 240ms', /\.(faq-answer|row-reveal) \{/],
  ['M20', say('نقطة «يعمل الآن»', 'Live dot'), 'opacity 0.35, 1.6s loop', /@keyframes live-dot/],
  ['M21', say('مباشر وقفل التعديل', 'Presence and edit lock'), 'animate-ping and animate-pulse', /animate-ping/],
  ['M22', say('زرار التحديث', 'Refresh button'), 'one turn, 500ms', /duration-500/],
  ['M23', say('معاينة الإعدادات', 'Settings preview'), '300ms', /transition-\[transform,width\] duration-300/],
  ['M24', say('التحميل', 'Loading'), 'skeleton shimmer 1.4s, refetch line 1.1s', /@keyframes skeleton-shimmer/],
  ['M25', say('الأزرار والبنود', 'Buttons and items'), 'colour only, 150ms; a pressed button moves 1px', /active:not-aria-\[haspopup\]:translate-y-px/],
  ['M26', say('التلميح', 'Tooltip'), 'appears after 120ms, no motion', /\}, 120\)/],
];
const motion = MOTION.map(([id, where, spec, pattern]) => [id, where, spec, locate(pattern)]).filter((r) => r[3]);

const shelf = join(kit, '..', '..', 'modules');
const known = new Set(existsSync(kit) ? [...walk(kit), ...(existsSync(shelf) ? walk(shelf) : [])].flatMap((f) => readFileSync(f, 'utf8').split('\n').map((l) => l.trim())) : []);
const foreign = [];
for (const [f, body] of text) {
  body.split('\n').forEach((line, i) => {
    if (/@keyframes|\.animate\(|\banimation:|\btransition:/.test(line) && !/none/.test(line) && !known.has(line.trim())) foreign.push([`\`${short(f)}:${i + 1}\``, `\`${line.trim().slice(0, 110)}\``]);
  });
}

const css = text.get(join(src, 'index.css')) ?? '';
const slots = (selector) => {
  const at = css.indexOf(selector);
  return at < 0 ? {} : Object.fromEntries([...css.slice(at, css.indexOf('\n}', at)).matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]));
};
const dark = slots(':root {');
const light = slots('html.light {');

const nav = [];
for (const [f, body] of text) {
  if (!/nav\.tsx?$/.test(f)) continue;
  let section = '';
  for (const m of body.matchAll(/labelKey:\s*'([^']+)'(?:,\s*path:\s*'([^']+)')?/g)) {
    if (m[2]) nav.push([label(section) || '—', `\`${m[2]}\``, label(m[1])]);
    else section = m[1];
  }
}
const routes = [];
for (const [, body] of text) for (const m of body.matchAll(/<Route\s+(index|path="([^"]+)")[^>]*element=\{<(\w+)/g)) if (m[2] !== '*') routes.push([`\`${m[2] ? `/${m[2].replace(/^\//, '')}` : '/'}\``, `\`${m[3]}\``]);
for (const [f, body] of text) {
  if (!/^modules\/[^/]+\/index\.tsx?$/.test(short(f))) continue;
  for (const m of body.matchAll(/labelKey: '([^']+)', path: '([^']+)'.*?sectionLabelKey: '([^']+)'.*?import\('\.\/(\w+)'\)/g)) {
    nav.push([label(m[3]), `\`${m[2]}\``, label(m[1])]);
    routes.push([`\`${m[2]}\``, `\`${m[4]}\``]);
  }
}
const pageOf = new Map(routes);

const titleOf = new Map();
const kindOf = new Map();
for (const [f, body] of text) for (const m of body.matchAll(/(\w+): \{ View: sheetView\(\(\) => import\('\.\/(\w+)'\)\)/g)) kindOf.set(m[1], short(f).replace(/index\.tsx?$/, `${m[2]}.tsx`));
for (const body of text.values()) for (const m of body.matchAll(/openSheet\('(\w+)',[^\n]*?, t\('([\w.]+)'\)\)/g)) if (kindOf.has(m[1])) titleOf.set(kindOf.get(m[1]), new Set([...(titleOf.get(kindOf.get(m[1])) ?? []), label(m[2])]));
const sheets = [];
const tables = [];
const calls = [];
for (const [f, body] of text) {
  if (/^components\/|^app\/LayerSheet/.test(short(f))) continue;
  for (const m of body.matchAll(/<(?:Layer)?Sheet\b/g)) {
    const part = body.slice(m.index, m.index + 900);
    const owner = [...body.slice(0, m.index).matchAll(/function ([A-Z]\w+)/g)].at(-1)?.[1] ?? basename(f);
    const keys = [...(part.match(/title=\{?([^\n]+)/)?.[1] ?? '').matchAll(/'([\w.]+\.[\w.]+)'/g)].map((k) => label(k[1]));
    sheets.push([`\`${owner}\``, (m[0] === '<Sheet' ? keys.join(' / ') : [...(titleOf.get(short(f)) ?? [])].join(' / ')) || say('اسم السجل', 'record name'), part.match(/size=(?:"(\w+)"|\{([^}]+)\})/)?.slice(1).filter(Boolean)[0]?.replace(/ as .*/, '') ?? 'md', /onSubmit=/.test(part) ? say('نعم', 'yes') : say('لا', 'no'), `\`${short(f)}:${lineOf(body, m.index)}\``]);
  }
  for (const m of body.matchAll(/<SmartTable\b/g)) {
    const part = body.slice(m.index, m.index + 6000);
    tables.push([`\`${part.match(/id="([^"]+)"/)?.[1] ?? '—'}\``, /remote=/.test(part) ? say('السيرفر', 'server') : say('المتصفح', 'browser'), [/selection=/.test(part) && say('تحديد متعدد', 'bulk'), /groups=/.test(part) && say('تقسيم', 'groups'), /exportName=/.test(part) && 'Excel', /actions=/.test(part) && say('إجراءات الصف', 'row actions'), /help=/.test(part) && say('شرح الحالات', 'status guide')].filter(Boolean).join(say('، ', ', ')), `\`${short(f)}:${lineOf(body, m.index)}\``]);
  }
  for (const m of body.matchAll(/import \{([^}]+)\} from '([^']*(?:api|queries|mutations)[^']*|\.\/(?:store|io)|@\/app\/(?:directory|trash))'/gi)) {
    for (const item of m[1].split(',').map((x) => x.trim())) if (/^(?!use[A-Z])[a-z]/.test(item) && !item.startsWith('type ') && new RegExp(`\\b${item}\\(|Fn: ${item}\\b`).test(body)) if (/^(get|list|fetch|add|create|save|set|edit|patch|update|remove|delete|drop|restore|move|order|hide|agree|accept|enter|end|enable|disable|switch|change)[A-Z]|^agree$|^enter$/.test(item) || /api|queries|mutations/i.test(m[2])) calls.push([item, m[2].startsWith('@/') ? `src${m[2].slice(1)}.ts` : `src/${short(join(dirname(f), m[2]))}.ts`]);
  }
}

const byFile = [...new Set(calls.map((c) => c[1]))].sort().map((f) => [`\`${f}\``, [...new Set(calls.filter((c) => c[1] === f).map((c) => `\`${c[0]}\``))].sort().join(' ')]);

const prefs = [...(text.get(join(src, 'preferences', 'preferences.ts')) ?? '').matchAll(/^ {2}(\w+): \[([^\]]+)\],$/gm)].map((m) => [`\`${m[1]}\``, label(`settings.${m[1]}.label`), [...m[2].matchAll(/'([^']+)'/g)].map((v) => (words.settings?.[m[1]]?.[v[1]] ?? (['on', 'open'].includes(v[1]) ? say('مفعّل', 'on') : say('مقفول', 'off')))).join(say('، ', ', '))]);
const perms = [...new Set([...text.values()].flatMap((body) => [...body.matchAll(/\b(?:can|useCan|allows|hasPermission)\(\s*'([\w.:-]+)'/g)].map((m) => m[1])))].sort();

const changed = [];
if (existsSync(kit)) for (const f of files) {
  const twin = join(kit, short(f));
  if (/^(components|hooks|lib|preferences|context)\//.test(short(f)) && existsSync(twin) && readFileSync(twin, 'utf8') !== text.get(f)) changed.push([`\`${short(f)}\``]);
}

const gap = say('> ✍️ يُكتب مع المشروع.', '> ✍️ Written with the project.');
const h = (n, a, e) => `\n## ${n}. ${say(a, e)}\n`;
const out = [
  `# ${say('وثيقة النقل', 'Handoff')}: ${opt('name', basename(join(root, '.')))}`,
  say('الأرقام والجداول متولّدة من الكود بـ`handoff.mjs`. أعد تشغيله بعد أي تغيير.', 'Numbers and tables are generated from the code by `handoff.mjs`. Run it again after any change.'),
  say('**القاعدة:** الشكل والحركة والنصوص تتنقل زي ما هي. اللي يتغيّر طبقة البيانات بس. أي اختلاف تاني يتكتب هنا ويتوافق عليه الأول.', '**Rule:** look, motion and wording move unchanged. Only the data layer changes. Any other difference is written here and approved first.'),
  h(1, 'طريقة النقل', 'How to move it'),
  say('1. ملفات `components` و`lib` و`hooks` و`preferences` و`index.css` تتنسخ، ما تتكتبش من جديد.\n2. الصفحات تتنسخ ويتبدّل فيها مصدر البيانات بس.\n3. قبل كل PR: `diff -r` مع المرجع. المسموح يظهر: الـimport ومصدر البيانات.', '1. `components`, `lib`, `hooks`, `preferences` and `index.css` are copied, never rewritten.\n2. Pages are copied and only their data source changes.\n3. Before each PR: `diff -r` against the source. Only imports and data calls may differ.'),
  `\n### ${say('اختلافات الـstack', 'Stack differences')}\n`,
  gap,
  h(2, 'الحركة', 'Motion'),
  table(['#', say('فين', 'Where'), say('المواصفة', 'Spec'), say('الكود', 'Code')], motion),
  `\n${say('كل الحركات بتقف مع إعداد الحركة ومع `prefers-reduced-motion`. القياس: `node motion.mjs <url>`.', 'Everything stops with the motion setting and with `prefers-reduced-motion`. Measure with `node motion.mjs <url>`.')}`,
  foreign.length ? `\n### ${say('⚠️ حركة من بره الجدول', '⚠️ Motion outside the table')}\n\n${table([say('الكود', 'Code'), say('السطر', 'Line')], foreign)}` : '',
  h(3, 'الألوان', 'Colours'),
  table([say('المتغير', 'Slot'), say('داكن', 'Dark'), say('فاتح', 'Light')], Object.entries(dark).map(([k, v]) => [`\`${k}\``, `\`${v}\``, `\`${light[k] ?? v}\``])),
  h(4, 'الصفحات', 'Pages'),
  table([say('القسم', 'Section'), say('المسار', 'Path'), say('الاسم', 'Name'), say('المكوّن', 'Component')], nav.map((r) => [...r, pageOf.get(r[1])])),
  `\n### ${say('مين يشوف إيه', 'Who sees what')}\n`,
  perms.length ? table([say('الصلاحيات المستخدمة في الكود', 'Permissions used in the code')], perms.map((p) => [`\`${p}\``])) : gap,
  h(5, 'الجداول', 'Tables'),
  table([say('الجدول', 'Table'), say('الفرز والصفحات', 'Sorting and paging'), say('فيه', 'Has'), say('الكود', 'Code')], tables),
  h(6, 'الشيتات', 'Sheets'),
  table([say('المكوّن', 'Component'), say('العنوان', 'Title'), say('العرض', 'Size'), say('نموذج حفظ', 'Form'), say('الكود', 'Code')], sheets),
  h(7, 'العمليات اللي محتاجة API', 'Calls that need an API'),
  table([say('ملف البيانات', 'Data file'), say('الدوال اللي بتقرأ أو بتغيّر', 'Functions that read or change')], byFile),
  h(8, 'تفضيلات المستخدم', 'User preferences'),
  table([say('المفتاح', 'Key'), say('الاسم', 'Name'), say('الاختيارات، الأول هو الافتراضي', 'Choices, the first is the default')], prefs),
  `\n${say('ترتيب الأعمدة والفرز والتقسيم وحجم الصفحة تتحفظ لكل مستخدم ولكل جدول من `lib/userStorage.ts`. في الإنتاج تتبدّل بالـAPI من نفس الملف.', 'Column order, sort, grouping and page size are saved per user and per table through `lib/userStorage.ts`. In production that one file is pointed at the API.')}`,
  h(9, 'حاجات ما تتنقلش', 'What does not move'),
  table([say('الملف', 'File'), say('البديل', 'Replaced by')], files.filter((f) => /^(mock|fixture|seed|demo|sample|mate)|mock/i.test(basename(f)) || /\bDEMO \?|if \(!DEMO\)/.test(text.get(f))).map((f) => [`\`${short(f)}\``, /DEMO/.test(text.get(f)) && !/sample\.ts/.test(f) ? say('صناديق «للتجربة فقط» تختفي في الـbuild النهائي', 'the “for trying only” boxes are gone in a production build') : 'API'])),
  h(10, 'القبول', 'Acceptance'),
  say('كل صفحة تتقفل لما:\n\n1. صورة قصاد صورة مع المرجع بنفس البيانات: 1440 و360، داكن وفاتح.\n2. النص متطابق حرف بحرف في كل لغة.\n3. `motion.mjs` ناجح.\n4. `audit-ui.mjs` من غير ملاحظات على 1440 و360 و320.\n5. الكيبورد: Tab وEscape والأسهم.\n6. مفيش وظيفة من المرجع ناقصة.', 'A page is closed when:\n\n1. It matches the source picture for picture with the same data: 1440 and 360, dark and light.\n2. The wording is identical in every language.\n3. `motion.mjs` passes.\n4. `audit-ui.mjs` is clean at 1440, 360 and 320.\n5. Keyboard: Tab, Escape and arrows.\n6. No function of the source is missing.'),
  changed.length ? `${h(11, 'ملفات مشتركة اتغيّرت عن الـskill', 'Shared files that differ from the skill')}\n${table([say('الملف', 'File')], changed)}` : '',
];
const target = opt('out', join(root, 'HANDOFF.md'));
writeFileSync(target, `${out.filter((x) => x !== '').join('\n').replace(/\n{3,}/g, '\n\n')}\n`);
console.log(`${target}: ${nav.length} pages, ${tables.length} tables, ${sheets.length} sheets, ${motion.length} motions, ${byFile.reduce((n, r) => n + r[1].split(' ').length, 0)} calls in ${byFile.length} files${foreign.length ? `, ${foreign.length} motions outside the table` : ''}`);
