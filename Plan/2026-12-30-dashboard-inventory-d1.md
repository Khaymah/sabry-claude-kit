# جرد features الداشبورد الحالي: Shell و Files و Relay

المسارات كلها نسبة لـ `/home/user/shared-memory-d0b/server`. الجرد من قراءة الكود بس، من غير تشغيل.

## الملخص

| الجزء | الصفوف | المدى |
|---|---|---|
| Shell | 79 | S1 .. S79 |
| Files | 113 | F1 .. F113 |
| Relay | 26 | R1 .. R26 |
| الإجمالي | 218 | |

## 1) Shell

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| S1 | شاشة الـ boot | state | قبل ما الـ SPA يركب: لوجو متحرك جوه `#root`. عنوان التبويب `الملفات · Shared Memory` ثابت ومش بيتغير مع الأقسام. الصفحة `lang="ar" dir="rtl"`. | `src/dashboard/views.tsx:34-59` |
| S2 | brand | nav | لوجو + `الذاكرة المشتركة` / `Shared Memory`. الضغط يعمل `Go("files")` من غير reload. `href="/dashboard"`. | `web/main.tsx:167-182` |
| S3 | tab `الملفات` | nav | الترتيب 1، icon `files`، path `/dashboard`. badge = `Stats.Files` (من غير `/index.md`). | `web/main.tsx:15,161` |
| S4 | tab `مستني موافقتك` | nav | الترتيب 2، icon `pending`، `/dashboard/pending` (خارج النطاق). badge = `Stats.Pending` بلون `warm` وبـ pulse. | `web/main.tsx:16,199` |
| S5 | tab `الاكونتات` | nav | الترتيب 3، icon `users`، `/dashboard/accounts`. badge = `Stats.Accounts` (الـ connections اللي مش revoked). | `web/main.tsx:17,161`، `src/dashboard/repository.ts:350-352` |
| S6 | tab `النشاط` | nav | الترتيب 4، icon `history`، `/dashboard/activity`. من غير badge. | `web/main.tsx:18` |
| S7 | tab `Relay` | nav | الترتيب 5، icon `cloud`، `/dashboard/relay`. من غير badge. | `web/main.tsx:19` |
| S8 | tab `المحذوفات` | nav | الترتيب 6، icon `trash`، `/dashboard/deleted`. من غير badge. | `web/main.tsx:20` |
| S9 | tab `التحديثات` | nav | الترتيب 7، icon `rocket`، `/dashboard/releases`. من غير badge. | `web/main.tsx:21` |
| S10 | سلوك الـ tabs | nav | الـ badge يظهر بس لو القيمة أكبر من 0. الـ tab الحالي `on` + `aria-current="page"` وبيتعمله `scrollIntoView`. tooltip = `الاسم (رقمه)` من 1 لـ 7. `aria-label="الأقسام"`. | `web/main.tsx:63-65,183-202` |
| S11 | تغيير القسم (`Go`) | nav | `history.pushState` + تفريغ الـ search + تغيير الـ route. المحتوى بيتعمله remount لما الـ route يتغير (`key={Route}`). الضغط على tab القسم الحالي مش بيعيد تحميله. | `web/main.tsx:94-100,254` |
| S12 | Back / Forward | nav | `popstate` بيغير الـ route بس، ومش بيفضي الـ search. path مش معروف = `files`. الـ slash الأخير بيتشال. | `web/main.tsx:24-27,127` |
| S13 | header search | filter | input `type="search"` واحد لكل الأقسام. قيمته `Query` مشتركة وكل صفحة بتفلتر بيها على الـ client. `aria-label="بحث"`. زرار الـ cancel بتاع المتصفح مخفي بالـ CSS. | `web/main.tsx:204-215`، `web/app.css:57` |
| S14 | placeholder الـ search | filter | بيتغير حسب القسم. Files: `دوّر في الأسماء والمسارات… Enter للبحث في المحتوى`. Relay: `دوّر بالـ repo أو الفرع…`. Pending: `دوّر في التغييرات…`. Accounts: `دوّر في الاكونتات…`. Activity: `دوّر بالملف أو الاكونت…`. Deleted: `دوّر في المحذوفات…`. Releases: `دوّر بالنسخة أو رقم الـ PR…`. | `web/main.tsx:14-22,210` |
| S15 | شارة `/` جوه الـ search | button | `Kbd` للعرض بس. مخفية عند 640px وأقل. | `web/main.tsx:214`، `web/app.css:348` |
| S16 | زرار الأوامر | button | icon `command` + `Ctrl K`. title `دوّر على أي حاجة (Ctrl K)`، aria `الأوامر`. يفتح الـ palette. الـ `Kbd` مخفي عند 1180px وأقل، والزرار كله مخفي عند 640px وأقل. | `web/main.tsx:217-220`، `web/app.css:459-460` |
| S17 | زرار الـ theme | button | title `الوضع الفاتح (t)` أو `الوضع الغامق (t)`، aria `الوضع`، icon `sun` / `moon`. مخفي عند 640px وأقل. | `web/main.tsx:221-223`، `web/app.css:348` |
| S18 | زرار الاختصارات | button | title `الاختصارات (?)`. يفتح dialog الاختصارات. مخفي عند 640px وأقل. | `web/main.tsx:224-226`، `web/app.css:348` |
| S19 | avatar (الحساب) | button | أول حرف من الإيميل uppercase، أو `؟` لحد ما `/me` يرد. aria `الحساب`، `aria-haspopup="menu"`، `aria-expanded`. يفتح / يقفل popover. | `web/main.tsx:227-237` |
| S20 | popover الحساب: الإيميل | state | الإيميل كامل (ltr، ellipsis). الـ popover بيتقفل بضغطة برّه أو `Esc` (ويرجع الـ focus للـ avatar). | `web/main.tsx:238-239`، `web/ui.tsx:312-347` |
| S21 | popover الحساب: `خروج` | button | `POST /logout` (أي error بيتبلع) وبعدين `location.href=/dashboard/login?msg=loggedout`. من غير confirm. | `web/main.tsx:240-250` |
| S22 | دخول وخروج من ناحية السيرفر | state | صفحة login server-rendered (إيميل، باسورد، TOTP 6 أرقام). `msg=loggedout` بيعرض `خرجت من الـ dashboard.`. قفل بعد 5 محاولات غلط. لو الـ session لسه صالحة، `/login` بيحوّل للـ dashboard. | `src/dashboard/routes.tsx:99-119`، `src/dashboard/views.tsx:7-15,91-113`، `src/auth/lockout.ts:1-20` |
| S23 | مدة الـ session | state | cookie `sm_dashboard` (HttpOnly، Secure، SameSite Strict). idle 30 دقيقة وحد أقصى 4 ساعات. الـ polling كل 60 ثانية بيجدد الـ idle طول ما التبويب مفتوح. | `src/dashboard/session.ts:11-21,56-80`، `web/main.tsx:152` |
| S24 | التعامل مع 401 | state | أي API call يرجع 401 يعمل `location.href=/dashboard/login?next=<pathname+search>` ويرمي `ApiError("Sign in again")`. من غير حماية لأي draft. | `web/api.ts:179-182` |
| S25 | قيود `next` | URL param | السيرفر بيقبل `next` لو طوله 300 أو أقل، بيبدأ بـ `/dashboard/`، من غير `\` أو control chars، ومش صفحة login. يعني `/dashboard?file=…` (من غير slash) بيترفض والمستخدم يرجع على `/dashboard` من غير الـ param. | `src/dashboard/routes.tsx:41-46` |
| S26 | redirects من السيرفر | URL param | `/dashboard/memory?path=X` يحوّل 301 لـ `/dashboard/?file=X`. `/dashboard/connections` يحوّل لـ `/dashboard/accounts`. أي صفحة من غير session تحوّل لـ `/login?next=`. | `src/dashboard/routes.tsx:123-131,164-165` |
| S27 | صفحات السيرفر اللي بتخدم الـ SPA | nav | `/`، `/pending`، `/accounts`، `/deleted`، `/activity`، `/relay`، `/releases` تحت `/dashboard`. فيه كمان `/dashboard/device` و `/dashboard/next` ومفيش link ليهم من الـ SPA الحالي. | `src/dashboard/routes.tsx:154-167` |
| S28 | `?file=` | URL param | path ملف. صفحة Files بتقراه وقت الـ mount وتفتح الـ drawer. | `web/pages/files.tsx:111,120` |
| S29 | `?folder=` | URL param | الفولدر المختار. غيابه = `/` (الكل)، وقيمته الفاضية = ملفات الجذر بس. | `web/pages/files.tsx:114,155` |
| S30 | `?new=1` | URL param | يفتح drawer إنشاء ملف بـ path `/` وبعدين يتشال من الـ URL. | `web/pages/files.tsx:141,156` |
| S31 | `localStorage` `sm-theme` | storage | قيمته `light` أو `dark` وأي قيمة تانية بتتجاهل. ده المفتاح الوحيد المستخدم. مفيش `sessionStorage`. | `web/main.tsx:47-52,104` |
| S32 | theme handling | state | قيمة محفوظة = `data-theme` على `<html>`. من غيرها الـ CSS بيمشي مع `prefers-color-scheme`. حالة الـ icon بتتحسب وقت التحميل بس (مفيش listener لتغيير النظام). بعد أول toggle مفيش رجوع لوضع "حسب النظام". | `web/main.tsx:54-59,79,102-107`، `src/dashboard/bundle.ts:23-25` |
| S33 | جلب `/me` | API call | `GET /me` يرجع `Email` و `Stats{Files,ThisWeek,Accounts,Pending}`. عند الـ mount، كل 60 ثانية، وبعد save / delete / undo / restore version (مش بعد move). الفشل صامت. | `web/main.tsx:85-92,126,152`، `src/dashboard/api.ts:94-97` |
| S34 | logout | API call | `POST /logout` من غير body، بيعمل revoke للـ session ويمسح `sm_dashboard` و `sm_consent`. | `web/api.ts:200`، `src/dashboard/api.ts:99-103` |
| S35 | wrapper كل الـ calls | API call | base `/dashboard/api`، `credentials: same-origin`، header `X-Requested-With: dashboard` (من غيره 403 `Forbidden`). JSON لو الـ Content-Type فيه `json` وإلا blob. الـ errors `{Error,Message,CurrentVersion?}`، والـ fallback `Error` + `statusText`. مفيش timeout ولا retry. | `web/api.ts:171-188`، `src/dashboard/api.ts:84-92` |
| S36 | حدود عامة على السيرفر | API call | body أقصاه 64 KB لكل طلبات `/dashboard`، و CSRF origin check. CSP: `default-src 'none'`، scripts و styles من `self` بس (من غير inline)، `frame-ancestors 'none'`. الـ API `Cache-Control: no-store`. | `src/dashboard/routes.tsx:26-38,66-72` |
| S37 | تقسيم الـ bulk | API call | `ChunkSize=200`. delete و move و restore بيتبعتوا دفعات ورا بعض ونتايجهم بتتجمع. لو دفعة رمت error، نتايج الدفعات اللي قبلها بتضيع من الـ UI. | `web/api.ts:190-196` |
| S38 | إشعار "نسخة جديدة" | state | السيرفر بيبعت `X-Dashboard-Version` على ردود الـ API، والـ client بيقارنه بـ `?v=` بتاع `spa.js`. أول اختلاف يطلع toast info لمدة 3600 ثانية: `نزلت نسخة جديدة من الداشبورد. حدّث الصفحة عشان تشتغل بيها.` مرة واحدة بس. | `web/api.ts:153-169,178`، `web/main.tsx:66-72`، `src/dashboard/routes.tsx:86-89` |
| S39 | زرار `حدّث` في الإشعار | button | `location.reload()` من غير حماية لأي تعديل مفتوح. | `web/main.tsx:69` |
| S40 | toasts: العرض | state | tones `info` / `success` / `danger` بـ icons `inbox` / `check` / `alert`. أقصى 4 (الأقدم بيتشال حتى لو عليه action). المدة الافتراضية 5 ثواني، من غير pause على hover. `role="status"` `aria-live="polite"`. تحت في ناحية الـ start. | `web/ui.tsx:102-142`، `web/app.css:301` |
| S41 | toast: زرار الـ action | button | يقفل الـ toast وبعدين ينفذ. icon `undo` ثابت لأي action (حتى `حدّث`). | `web/ui.tsx:144-156` |
| S42 | toast: زرار `اقفل` | button | X لكل toast. | `web/ui.tsx:157-159` |
| S43 | فتح الـ palette | shortcut | `Ctrl+K` أو `Cmd+K` toggle، وشغال حتى وانت بتكتب. | `web/main.tsx:129-133` |
| S44 | palette: عند الفتح | API call | يفضي الـ query، الاختيار على أول صف، focus بعد 20ms، ويجيب `GET /files` من جديد (القائمة القديمة ظاهرة لحد ما يرد). الفشل = مفيش ملفات. مفيش loading. | `web/palette.tsx:34-42` |
| S45 | palette: input | form field | placeholder `اكتب اسم ملف أو أمر…` + `Kbd Esc`. | `web/palette.tsx:77-106` |
| S46 | palette: الترتيب والمطابقة | filter | client فقط و lowercase (من غير تطبيع عربي). substring أعلى من subsequence. الأوامر بتتطابق على `Label+Hint`، والملفات على `Title` أو `Path` (الـ path أقل 5). النتايج مخلوطة بالـ score، أقصى 40. | `web/palette.tsx:14-25,44-57` |
| S47 | palette: من غير query | state | كل الأوامر + آخر 6 ملفات بـ `UpdatedAt`. | `web/palette.tsx:47-52` |
| S48 | palette: شكل صف الأمر | state | icon + label + hint + `Kbd` للمفتاح لو موجود. | `web/palette.tsx:120-127` |
| S49 | palette: شكل صف الملف | state | icon `files` + `Title` + `Path` (ltr) + اسم الملف على الطرف. | `web/palette.tsx:120-128` |
| S50 | أمر الانتقال للأقسام (7) | button | أمر لكل tab بنفس الاسم والـ icon، hint `افتح القسم`، والمفتاح المعروض من 1 لـ 7. | `web/main.tsx:110` |
| S51 | أمر `ملف جديد` | button | hint `اعمل ملف في الذاكرة`، مفتاح `n`. في Files يبعت event `sm:new-file` (path `/`)، ومن قسم تاني يروح `?new=1`. | `web/main.tsx:111` |
| S52 | أمر الـ theme | button | label `الوضع الفاتح` / `الوضع الغامق`، hint `غيّر شكل الداشبورد`، مفتاح `t`. | `web/main.tsx:112` |
| S53 | أمر `اختصارات الكيبورد` | button | يفتح الـ dialog. مفتاح `?`. | `web/main.tsx:113` |
| S54 | أمر `خروج` | button | نفس S21. | `web/main.tsx:114-122` |
| S55 | palette: فتح ملف | nav | في `/dashboard` يبعت `sm:open-file`، ومن غيره يروح `?file=<path>`. نفس الدالة بيستخدمها Activity (صف النشاط، ما عدا Delete / Propose / Reject). | `web/main.tsx:265`، `web/pages/activity.tsx:30-33,140` |
| S56 | palette: مفاتيح | shortcut | `↑` `↓` (من غير لف)، `Enter` يختار، `Esc` يقفل. hover بيغير الاختيار، والضغط على الـ scrim بيقفل. footer: `اختار` و `افتح`. | `web/palette.tsx:59-70,88-103,117,133-140` |
| S57 | palette: مفيش نتايج | state | `مفيش حاجة بالاسم ده.` | `web/palette.tsx:131` |
| S58 | `/` | shortcut | focus + select للـ header search. شغال حتى لو فيه drawer أو dialog مفتوح. | `web/main.tsx:139-142` |
| S59 | `Esc` في الـ search | shortcut | blur للـ input. | `web/main.tsx:134-137` |
| S60 | `?` | shortcut | يفتح dialog الاختصارات. | `web/main.tsx:143` |
| S61 | `t` | shortcut | toggle للـ theme. متعطل لو فيه drawer أو dialog أو palette مفتوح. | `web/main.tsx:144` |
| S62 | `1` .. `6` | shortcut | انتقال لأول 6 أقسام. `7` (التحديثات) مش شغال رغم إن الـ tooltip والـ palette بيعرضوه. متعطل مع drawer أو dialog. | `web/main.tsx:145-147` |
| S63 | قواعد عامة للاختصارات | shortcut | متعطلة وانت في input / textarea / select / contentEditable، ومع `Ctrl` / `Meta` / `Alt` (ما عدا Ctrl+K). المقارنة بـ `Event.key` (الحرف الناتج من الـ layout). | `web/main.tsx:134-138`، `web/ui.tsx:458-462` |
| S64 | dialog `اختصارات الكيبورد` | state | قائمة من عمودين، 14 سطر: `/` ركّز على البحث؛ `j  k` انزل وطلع في الصفوف؛ `x` حدد الصف؛ `Shift + x` حدد من آخر صف لحد هنا؛ `Ctrl + A` حدد الكل؛ `Enter` افتح الصف؛ `Delete` امسح المحدد؛ `n` ملف جديد؛ `Ctrl + S` احفظ وانت بتعدّل؛ `Esc` اقفل أو الغي التحديد؛ `Ctrl + K` دوّر على أي ملف أو أمر؛ `1 … 6` انتقل بين الأقسام؛ `t` غيّر الوضع فاتح أو غامق؛ `?` الاختصارات دي. | `web/main.tsx:29-44,266-277` |
| S65 | `Dialog` المشترك | state | يتقفل بالـ scrim أو X (aria `اقفل`) بس، ومفيش handler لـ `Esc`. focus على أول input / select / textarea / `button.primary`. من غير focus trap. | `web/ui.tsx:216-239` |
| S66 | `Drawer` المشترك | state | scrim + X (aria `اقفل`، title `اقفل (Esc)`) + focus على الـ panel. `Esc` مش جزء من الـ component وكل مستخدم لازم يعمله بنفسه. من غير focus trap ولا إرجاع focus. full screen تحت 640px. | `web/ui.tsx:184-214`، `web/app.css:355` |
| S67 | `Popover` / `Menu` المشترك | state | position واعي بالـ RTL وبيقلب لفوق لو مفيش مكان، وبيتحدث مع resize / scroll. يتقفل بضغطة برّه أو `Esc`. مفيش تنقل بالأسهم. | `web/ui.tsx:290-372` |
| S68 | tooltips | state | أي عنصر عليه `title`: الـ attribute بيتنقل لـ `data-tip` ويظهر bubble بعد 350ms على hover وفورا مع focus. يختفي مع scroll أو ضغطة أو focusout. | `web/ui.tsx:374-423` |
| S69 | تنسيق التاريخ النسبي | state | `ar-EG` بأرقام لاتينية. أقل من دقيقة `دلوقتي`، و `null` = `لسه`. وحدات من سنة لدقيقة. | `web/ui.tsx:58-80` |
| S70 | تنسيق التاريخ الكامل | state | `dateStyle medium` + `timeStyle short`، و `null` = `لسه`. | `web/ui.tsx:58,69-71` |
| S71 | تنسيق الحجم | state | أقل من 1024 بـ `B`، وبعدها `KB` بس (خانة عشرية تحت 10240). مفيش MB. | `web/ui.tsx:82-85` |
| S72 | نسخ للـ clipboard | button | نجاح: `اتنسخ.` (ثانيتين). فشل: `المتصفح منع النسخ. علّم النص وانسخه بإيدك.` | `web/ui.tsx:449-456` |
| S73 | responsive: اسم الـ brand | state | `brand-words` مخفية عند 1440px وأقل، والـ brand كله مخفي عند 480px وأقل. | `web/app.css:324-326,376-378` |
| S74 | responsive: أسماء الـ tabs | state | عند 1320px وأقل الاسم للـ tab الحالي بس، وعند 900px وأقل icons وbadges بس. الـ tabs بتعمل scroll أفقي. | `web/app.css:45,327-330,339-344` |
| S75 | responsive: الـ search | state | عند 900px وأقل بينزل سطر لوحده بعرض كامل. | `web/app.css:339-341` |
| S76 | theme على الموبايل | state | عند 640px وأقل زرار الـ theme وزرار الأوامر مخفيين، فمفيش طريقة touch لتغيير الـ theme. `خروج` لسه في الـ avatar. | `web/app.css:348,460` |
| S77 | reduced motion | state | `prefers-reduced-motion` بيلغي الـ animations والـ transitions. | `web/app.css:379-381` |
| S78 | focus ظاهر | state | `:focus-visible` outline بلون primary، و disabled بـ opacity .5. | `web/app.css:30-31` |
| S79 | `Shell` context | state | كل صفحة بتاخد `Query` و `SetQuery` و `Stats` و `Refresh` و `Go`. | `web/shell.ts:6-18`، `web/main.tsx:164` |

## 2) Files

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| F1 | جلب القائمة | API call | `GET /files` يرجع `Items{Path,Title,Version,UpdatedAt,WrittenBy,Bytes}` و `Truncated`. حد 5000 مرتبين بالـ path، ومن غير `/index.md`. مفيش pagination ولا auto-refresh (بيتعاد بعد العمليات بس). | `web/pages/files.tsx:127-137`، `src/dashboard/repository.ts:136-144` |
| F2 | loading | state | 12 صف skeleton × 7 أعمدة، والعداد `…`. | `web/pages/files.tsx:344,412`، `web/ui.tsx:254-268` |
| F3 | error في القائمة | state | toast `مقدرتش أجيب الملفات. جرّب تاني.` والقائمة تبقى فاضية، فيظهر empty `الذاكرة فاضية لسه`. مفيش زرار retry. | `web/pages/files.tsx:133-136,470` |
| F4 | الذاكرة فاضية | state | `الذاكرة فاضية لسه` + `أول ما أي اكونت يكتب حاجة هتظهر هنا، أو اعمل أول ملف بنفسك.` + زرار `ملف جديد` (path `/`). | `web/pages/files.tsx:467-479` |
| F5 | مفيش تطابق | state | `مفيش ملفات تطابق الفلاتر` من غير نص ولا زرار. | `web/pages/files.tsx:470` |
| F6 | مفيش نتايج بحث محتوى | state | icon `search` + `مفيش ملف فيه الكلام ده`. | `web/pages/files.tsx:469-470` |
| F7 | side: `كل الملفات` | filter | العدد الكلي. يرجع `Folder=/` و `View=all`. | `web/pages/files.tsx:66-70` |
| F8 | side: `اتعدّلت الأسبوع ده` | filter | `View=recent`: آخر 7×24 ساعة، بالعدد. مش محفوظ في الـ URL. | `web/pages/files.tsx:60,71-75,195` |
| F9 | side: الجذر `/` | filter | يظهر بس لو فيه ملفات في الجذر. يعرض ملفات الجذر المباشرة فقط (`Folder=""`). | `web/pages/files.tsx:61,79-85,198` |
| F10 | tree الفولدرات | grouping | تحت عنوان `الفولدرات`. كل المستويات مشتقة من الـ paths، مرتبة أبجديا بالمسار الكامل، ومن غير طي / فتح. | `web/pages/files.tsx:49-59,77-102` |
| F11 | عناصر الـ tree | filter | اسم آخر segment، icon `folder` / `folderOpen` للمختار، indentation لحد depth 4، title = المسار الكامل. الاختيار بيشمل الفولدرات الفرعية. | `web/pages/files.tsx:86-101,198` |
| F12 | عداد كل فولدر | state | عدد الملفات recursive. مبني على كل الملفات مش المفلترة. | `web/pages/files.tsx:51-57,99` |
| F13 | tree فاضي | state | `مفيش فولدرات لسه.` | `web/pages/files.tsx:103` |
| F14 | أثر الاختيار من الـ side | filter | يغير الفولدر والـ view، يمسح نتايج بحث المحتوى، ويمسح التحديد. مش بيمسح الـ search ولا الكاتب ولا التاريخ. | `web/pages/files.tsx:333-338` |
| F15 | side على الشاشات الصغيرة | state | عند 960px وأقل بيبقى شريط أفقي بـ scroll فوق الجدول، وعنوان `الفولدرات` مخفي (والـ depth indentation متلغي). | `web/app.css:331-338` |
| F16 | عنوان الـ toolbar | state | `نتايج البحث في المحتوى`، أو `اتعدّلت الأسبوع ده`، أو `كل الملفات`، أو `الجذر /`، أو مسار الفولدر (ltr). | `web/pages/files.tsx:324,343` |
| F17 | عداد العنوان | state | عدد الصفوف الظاهرة. | `web/pages/files.tsx:344` |
| F18 | فلترة فورية من الـ search | filter | client، من أول حرف ومن غير debounce، `includes` على `Path` أو `Title` (case-insensitive). | `web/pages/files.tsx:190,209` |
| F19 | بحث المحتوى بـ `Enter` | filter | `Enter` في الـ header search (query بعد trim مش فاضي). من غير حد أدنى للطول. الفلترة الفورية شغالة لحد ما الرد يوصل. | `web/pages/files.tsx:164-183` |
| F20 | `GET /search?q=` | API call | السيرفر: trim + أول 200 حرف، أقصى 20 نتيجة `{Path,Title,Snippet,UpdatedAt}`. full-text مع تطبيع عربي وشيل أداة التعريف، ولو النتايج أقل من 3 يضيف تشابه على العنوان / المسار (0.2). query من غير كلمات = `[]`. `Snippet` = أول 200 حرف من المحتوى مش مكان التطابق. `/index.md` ممكن يشغل خانة والـ client يخفيه. | `web/api.ts:214`، `src/dashboard/api.ts:184-188`، `src/memory/repository.ts:208-244`، `src/memory/normalize.ts:5-43` |
| F21 | chip `بيدوّر…` | state | طول ما طلب البحث شغال. | `web/pages/files.tsx:353` |
| F22 | error البحث | state | toast `البحث في المحتوى وقع. جرّب تاني.` والنتايج السابقة (لو فيه) بتفضل. | `web/pages/files.tsx:175-179` |
| F23 | شكل نتايج البحث | state | نفس الجدول بترتيب السيرفر (الـ sort ملغي)، والفولدر / view / كاتب / تاريخ متجاهلين. الـ snippet (سطر واحد) بيحل محل اسم الملف تحت العنوان. | `web/pages/files.tsx:192-194,212,436` |
| F24 | chip نتيجة البحث | button | `"الكلمة"` + X. يفضي الـ search فتختفي النتايج. | `web/pages/files.tsx:347-352` |
| F25 | إلغاء النتايج بتغيير الـ search | state | أي تغيير في النص (بعد trim) عن query البحث يمسح النتايج. مفيش إلغاء لطلب شغال. | `web/pages/files.tsx:160-162` |
| F26 | menu `الكاتب` | filter | `كل الاكونتات` + كل `WrittenBy` موجود. `null` = `من الداشبورد`. اختيار واحد بعلامة صح، والـ chip بيعرض الاسم ويبقى active. | `web/pages/files.tsx:187,354-363`، `web/ui.tsx:425-432` |
| F27 | menu `التاريخ` | filter | `أي وقت` / `النهارده` (نفس اليوم) / `آخر 7 أيام` / `آخر 30 يوم` / `أقدم من 30 يوم`. على `UpdatedAt`. | `web/pages/files.tsx:30-36,201-208,364-370` |
| F28 | `امسح الفلاتر` | button | يظهر لو فيه كاتب أو تاريخ أو نص search. يمسح التلاتة (ومعاهم نتايج البحث). مش بيمسح الفولدر / view / sort. | `web/pages/files.tsx:325,371-383` |
| F29 | زرار `تصدير` (toolbar) | button | كل الصفوف الظاهرة. title `نزّل اللي ظاهر كـ tar`. disabled لو مفيش صفوف. | `web/pages/files.tsx:386-389` |
| F30 | `POST /files/export` | API call | `{Paths}` من 1 لـ 1000 (`MaxBulkItems*5`)، ومش متقسم chunks، وتحت حد body 64 KB. أكتر من 1000 = 400 `Invalid`. بيرجع `application/x-tar` بالملفات الحية الموجودة بس. | `web/api.ts:213`، `src/dashboard/api.ts:35,174-182`، `src/dashboard/repository.ts:204-210` |
| F31 | ملف الـ tar | state | الاسم `memory-YYYY-MM-DD.tar` (تاريخ UTC من الـ client). الـ entries `memory<path>`، و PAX header للأسماء أطول من 100 byte. | `web/pages/files.tsx:264`، `src/dashboard/api.ts:58-78`، `src/relay/export.ts:103-115` |
| F32 | رسايل التصدير | state | `ملف واحد في ملف tar.` / `N ملفات في ملف tar.` (N = المطلوب مش الراجع). الفشل toast بـ `ErrorText`. مفيش loading ولا منع ضغط مكرر. | `web/pages/files.tsx:261-269` |
| F33 | زرار `ملف جديد` | button | title `ملف جديد (n)`. الـ path المبدئي `<الفولدر المختار>/` أو `/`. | `web/pages/files.tsx:390-393` |
| F34 | checkbox `حدد الكل` | bulk action | حالات checked / mixed (icon `x`) / فاضي على الصفوف الظاهرة. من mixed بيحدد الكل، ومن checked بيلغي. | `web/pages/files.tsx:401`، `web/table.tsx:38-48` |
| F35 | checkbox الصف | bulk action | aria `حدد <Title>`. toggle من غير فتح الملف. | `web/pages/files.tsx:426-428` |
| F36 | Shift+click | bulk action | range من آخر صف اتعمله toggle، والحالة = عكس حالة الصف المضغوط. | `web/table.tsx:22-36` |
| F37 | تنضيف التحديد مع الفلترة | state | أي صف يختفي من القائمة (فلتر / search) بيتشال من التحديد نهائيا. | `web/table.tsx:17-20` |
| F38 | عمود `الاسم` | column + sort | sort بـ `Title`. icon حسب النوع + `Title` بخط تقيل + اسم الملف (ltr) أو الـ snippet. ellipsis. | `web/pages/files.tsx:403,429-439` |
| F39 | عمود `الفولدر` | column + sort | sort بالمسار. chip بمسار الفولدر. مخفي لما عرض الجدول 1000px وأقل. | `web/pages/files.tsx:404,440-453`، `web/app.css:358-360` |
| F40 | ضغط chip الفولدر | filter | يفلتر على الفولدر (الجذر = ملفات الجذر بس)، `View=all`، ويمسح نتايج البحث. مش بيفتح الملف. | `web/pages/files.tsx:444-449` |
| F41 | عمود `آخر كاتب` | column + sort | `WrittenBy` أو `من الداشبورد` (نقطة بلون مختلف). في الـ sort الـ `null` دايما في الآخر في الاتجاهين. مخفي عند 820px وأقل. | `web/pages/files.tsx:405,454-456`، `web/table.tsx:113-120` |
| F42 | عمود `النسخة` | column + sort | `v<Version>`. مخفي عند 680px وأقل. | `web/pages/files.tsx:406,457`، `web/app.css:364-366` |
| F43 | عمود `الحجم` | column + sort | `Bytes(File.Bytes)`. مخفي عند 680px وأقل. | `web/pages/files.tsx:407,458` |
| F44 | عمود `آخر تعديل` | column + sort | نسبي من `UpdatedAt` مع tooltip بالتاريخ الكامل. مخفي عند 420px وأقل. | `web/pages/files.tsx:408,459-461`، `web/app.css:373-375` |
| F45 | قواعد الـ sort | sort | الافتراضي `UpdatedAt` desc. نفس العمود يعكس. عمود جديد asc، ما عدا `آخر تعديل` desc. `localeCompare` بـ `ar`. سهم + `aria-sort`. مش محفوظ في URL ولا storage. | `web/pages/files.tsx:125,213-215,315-322`، `web/table.tsx:97-120` |
| F46 | ضغط الصف | button | يحط الـ cursor ويفتح الـ drawer. الصف المفتوح عليه class `opened`. | `web/pages/files.tsx:417-425` |
| F47 | footer العدد | state | `<ظاهر> من <الكل> ملف`، و `· ظاهر أول 5000 بس` لو `Truncated`. | `web/pages/files.tsx:483-486` |
| F48 | footer hints | state | `j k تنقل · x تحديد · Enter فتح · ? الكل`. مخفي عند 640px وأقل. | `web/pages/files.tsx:487-490`، `web/app.css:352` |
| F49 | `j` / `↓` و `k` / `↑` | shortcut | تحريك الـ cursor مع scroll للصف. مقصوص على أول وآخر صف. | `web/table.tsx:69-76` |
| F50 | `x` / `Space` | shortcut | toggle لصف الـ cursor. `Shift+Space` يعمل range. `Shift+x` بيوصل `X` فمش بيتطابق. | `web/table.tsx:77-82` |
| F51 | `Ctrl/Cmd+A` | shortcut | يحدد كل الظاهر. | `web/table.tsx:63-67` |
| F52 | `Enter` | shortcut | يفتح صف الـ cursor. متجاهل لو الـ focus على button / link / عنصر له `role`. | `web/table.tsx:62,83` |
| F53 | `Delete` أو `#` | shortcut | يمسح المحدد فورا (لو فيه تحديد). | `web/table.tsx:84` |
| F54 | `n` | shortcut | ملف جديد بالفولدر المختار. | `web/table.tsx:85-87`، `web/pages/files.tsx:312` |
| F55 | `Esc` في الجدول | shortcut | يلغي التحديد. | `web/table.tsx:88` |
| F56 | تعطيل مفاتيح الجدول | state | متعطلة لو الـ drawer أو dialog النقل مفتوح، أو وانت بتكتب، أو مع `Alt`. مش متعطلة مع dialog الاختصارات أو menu مفتوح. | `web/pages/files.tsx:304-306`، `web/table.tsx:61` |
| F57 | bulk bar | bulk action | يظهر تحت لما التحديد أكبر من 0: `N محدد`، `aria-label="أوامر على المحدد"`. مخفي بـ opacity / transform بس (لسه في الـ DOM). | `web/pages/files.tsx:492`، `web/ui.tsx:270-283`، `web/app.css:215-216` |
| F58 | bulk `نقل` | bulk action | يفتح dialog النقل بالمحدد. | `web/pages/files.tsx:493-496` |
| F59 | bulk `تصدير` | bulk action | tar للمحدد (نفس حدود F30). | `web/pages/files.tsx:497-500` |
| F60 | bulk `مسح` | bulk action | مسح من غير confirm. disabled وقت `Busy`. | `web/pages/files.tsx:501-504` |
| F61 | bulk X | button | `إلغاء التحديد`، title `إلغاء التحديد (Esc)`. | `web/ui.tsx:278-280` |
| F62 | المسح (فردي و bulk) | bulk action | مفيش أي نص تأكيد. ينفذ ويمسح التحديد ويعيد التحميل و `/me`. لو الملف المفتوح اتمسح الـ drawer يتقفل. | `web/pages/files.tsx:226-236` |
| F63 | `POST /files/delete` | API call | `{Items:[{Path,Version}]}` من 1 لـ 200 لكل دفعة. كل ملف transaction لوحده: `Conflict` لو النسخة اتغيرت، `NotFound`، `Invalid` لـ `/index.md`. بيرجع `Id` للمسترجع. soft delete. | `web/api.ts:211`، `src/dashboard/api.ts:157-161`، `src/dashboard/repository.ts:146-163` |
| F64 | toast نتيجة المسح | state | لمدة 8 ثواني: `الملف اتمسح.` أو `ملف واحد اتمسحوا.` / `N ملفات اتمسحوا.` أو `X اتمسحوا، وY لأ (السبب).`. السبب من أول فاشل: `Conflict` = `اتغيّروا أو المسار مشغول`، غيره `مش موجودين أو المسار غلط`. danger لو مفيش ولا واحد نجح. | `web/pages/files.tsx:40-46,232,237-253` |
| F65 | `تراجع` | button | `POST /deleted/restore {Ids}` (uuid، 200 لكل دفعة). النتيجة `رجعوا تاني.` أو `رجع X من Y.` (3 ثواني) وبعدين reload. من غير catch لو الطلب فشل. النسخة بتزيد 1، و `Conflict` لو المسار اتشغل. | `web/pages/files.tsx:240-250`، `src/dashboard/api.ts:257-261`، `src/dashboard/repository.ts:307-334` |
| F66 | error المسح / النقل | state | toast `ErrorText`. في المسح مفيش reload بعد الـ error. | `web/pages/files.tsx:254-258,297-301` |
| F67 | dialog النقل | form field | العنوان `انقل الملف` / `انقل N ملفات`. label `المسار الجديد، أو الفولدر` / `الفولدر الجديد`. المبدئي: المسار الكامل لملف واحد، أو فولدر أول ملف. datalist بالفولدرات اللي فيها ملفات مباشرة. | `web/pages/files.tsx:271-276,524-556` |
| F68 | نص المساعدة في النقل | state | `الملف القديم بيتمسح ويتعمل نسخة على المسار الجديد في نفس الخطوة. لو فيه ملف بنفس الاسم هناك، مش هكتب فوقه.` | `web/pages/files.tsx:557-559` |
| F69 | زرار `انقل` | button | disabled وقت `Busy` أو لو القيمة مش بتبدأ بـ `/`. `Enter` في الـ input بينفذ من غير شرط الـ `/`. | `web/pages/files.tsx:533,547-549` |
| F70 | زرار `إلغاء` في النقل | button | يقفل الـ dialog (ومعاه X والـ scrim، ومفيش `Esc`). | `web/pages/files.tsx:530-532` |
| F71 | قواعد حساب الهدف | form field | trim وشيل الـ slashes الأخيرة. ملف واحد + هدف بينتهي بـ `.md` = مسار كامل، غير كده فولدر + اسم الملف. اللي هدفه نفس مكانه بيتشال، ولو الكل كده يقفل في صمت. | `web/pages/files.tsx:278-289` |
| F72 | `POST /files/move` | API call | `{Items:[{Path,Version,To}]}` من 1 لـ 200. 400 للدفعة كلها لو هدفين متطابقين (`Two files would land on the same path`) أو أي `To` غلط أو `/index.md`. لكل ملف: `NotFound`، `Conflict` (اتغير أو الهدف موجود)، `Invalid` (محتوى)، `Internal`. | `web/api.ts:212`، `src/dashboard/api.ts:163-172`، `src/dashboard/repository.ts:165-202` |
| F73 | نتيجة النقل | state | `الملف اتنقل.` أو صيغة F64 بفعل `اتنقلوا`. لو المفتوح اتنقل الـ drawer يتابع المسار الجديد. يمسح التحديد ويعيد التحميل (من غير `/me`). | `web/pages/files.tsx:290-296` |
| F74 | فتح الـ drawer | state | wide. بيتفتح بصف، `Enter`، `?file=`، أو event `sm:open-file`. الملف المفتوح بيتكتب في `?file=` بـ `replaceState`. | `web/pages/files.tsx:142,152-158,507-523`، `web/pages/file-drawer.tsx:48,139` |
| F75 | `GET /file?path=` | API call | يرجع `Memory{Path,Title,Version,UpdatedAt,WrittenBy,Content}` و `Events` (آخر 20). 404 `NotFound` لو مش موجود أو المسار غير صالح. | `web/api.ts:202`، `src/dashboard/api.ts:107-111`، `src/dashboard/repository.ts:216-238` |
| F76 | loading الـ drawer | state | skeleton 4 خطوط، والعنوان `…` في أول فتح (أو عنوان وأزرار الملف السابق لحد ما الجديد يوصل). | `web/pages/file-drawer.tsx:64-74,133,209` |
| F77 | ملف مش موجود | state | العنوان `مش موجود`، و empty `الملف مش موجود` / `يمكن اتمسح أو اتنقل من اكونت تاني.`. أي error (حتى شبكة) بيظهر كده. | `web/pages/file-drawer.tsx:70-73,133,210` |
| F78 | chip المسار | button | title `انسخ المسار`. ينسخ `Path`. | `web/pages/file-drawer.tsx:144-147` |
| F79 | meta الـ header | state | `v<Version>`، الكاتب أو `من الداشبورد`، وقت نسبي مع tooltip كامل. | `web/pages/file-drawer.tsx:148-152` |
| F80 | زرار `عدّل` | button | title `عدّل (e)`. أزرار الـ header (F80 لـ F83) بتختفي وقت التعديل والإنشاء، وظاهرة في كل الـ tabs. | `web/pages/file-drawer.tsx:156-162` |
| F81 | زرار `انقل` | button | dialog النقل للملف ده، والـ drawer يفضل وراه. | `web/pages/file-drawer.tsx:163-165`، `web/pages/files.tsx:522` |
| F82 | زرار `نزّل` | button | تنزيل المحتوى المحفوظ من الـ client كـ `text/markdown` باسم الملف. من غير API. | `web/pages/file-drawer.tsx:166-174` |
| F83 | زرار `امسح` | button | مسح فوري من غير confirm، مع toast `تراجع`. مفيش disabled وقت التنفيذ (بس `Busy` بيتجاهل التكرار). | `web/pages/file-drawer.tsx:175-177`، `web/pages/files.tsx:227,521` |
| F84 | X الـ drawer والـ scrim | button | يقفلوا فورا من غير أي سؤال حتى لو فيه تعديل مش محفوظ. | `web/ui.tsx:191,202-204`، `web/pages/files.tsx:511-514` |
| F85 | tab `المحتوى` | button | الافتراضي مع كل ملف. عرض أو editor. | `web/pages/file-drawer.tsx:232-234,243-256` |
| F86 | tab `النسخ` | button | العداد = رقم النسخة الحالية (مش عدد النسخ المحفوظة). | `web/pages/file-drawer.tsx:235-237` |
| F87 | tab `السجل` | button | العداد = عدد الأحداث (أقصى 20). | `web/pages/file-drawer.tsx:238-240` |
| F88 | عناصر السجل | state | الأحدث فوق: `اتعمل` / `اتعدّل` / `اتمسح` / `رجع من المحذوفات` / `اقتراح` / `اتوافق عليه` / `اترفض` (action مش معروف زي `Read` بيظهر بالإنجليزي). `v`، tag `بموافقتك` لو `FromReview`، الحساب، الوقت، ونقطة ملونة. | `web/pages/file-drawer.tsx:7-15,269-285`، `src/memory/repository.ts:312-318` |
| F89 | شريط العرض | state | chip الامتداد (`.md`) + نوعه `Markdown` / `كود` / `نص`. | `web/file-view.tsx:13-19` |
| F90 | toggle العرض | button | `معروض` (أو `ملوّن` للكود) و `النص الأصلي`. مش محفوظ، وبيرجع للافتراضي مع تغيير الملف أو الـ tab. مش موجود للـ `text`. | `web/file-view.tsx:8,20-29` |
| F91 | النص الأصلي | state | `<pre>` بـ `dir="auto"` و wrap. | `web/file-view.tsx:31-34` |
| F92 | دبل كليك على المحتوى | button | يدخل وضع التعديل (في أي وضع عرض). | `web/file-view.tsx:32,36,38` |
| F93 | Markdown: الأساس | state | `marked` بـ GFM (جداول، strikethrough)، `breaks:false`. raw HTML بيتعرض كنص. لو الـ parse وقع = `<pre>` بالنص. مفيش معالجة خاصة للـ frontmatter. | `web/markdown.ts:71-75,107-113` |
| F94 | Markdown: الـ links | state | `http` / `https` / `mailto` / `#` بس، وغيرها (ومنها النسبية) نص عادي. الخارجية `target=_blank rel="noopener noreferrer nofollow"`، title = العنوان أو الـ URL، وchip بالـ host. | `web/markdown.ts:60,81-87,99-103` |
| F95 | Markdown: الصور | state | مفيش `img`. link نصه `صورة: <alt أو URL>`، ولو الـ URL مش آمن يظهر الـ alt بس. | `web/markdown.ts:91-93` |
| F96 | Markdown: task lists | state | مربع للعرض بس (`task` / `done`)، مش قابل للضغط. | `web/markdown.ts:88-90`، `web/app.css:519-522` |
| F97 | Markdown: اتجاه النص | state | `dir="auto"` على P, LI, H1-H6, BLOCKQUOTE, TD, TH. | `web/markdown.ts:104` |
| F98 | Markdown: sanitize | state | DOMPurify. tags: h1-h6, p, br, hr, ul, ol, li, blockquote, pre, code, span, div, a, strong, em, del, s, table, thead, tbody, tr, th, td. attrs: href, title, target, rel, class, dir, type, checked, disabled, align, start. URIs: http, https, mailto, #. | `web/markdown.ts:114-118` |
| F99 | code blocks و highlighting | state | دايما LTR مع label اللغة. لغات: bash, css, diff, go, ini, javascript, json, markdown, python, sql, typescript, xml, yaml + aliases (sh, js, ts, py, yml, toml, env, html, md, patch, golang, jsonl وغيرها). لغة مش معروفة = نص escaped. مفيش زرار copy على الـ blocks. | `web/markdown.ts:18-58,76-80` |
| F100 | وضع التعديل | form field | textarea واحدة للمحتوى كله (`dir="auto"`، `spellcheck=false`، focus بعد 60ms، placeholder `# العنوان` ثم `اكتب هنا…`). مفيش حقل عنوان: السيرفر بياخده من أول `# ` وإلا اسم الملف. التبديل بين الـ tabs بيحافظ على الـ draft. `عدّل` من tab تاني بيظهر الـ footer من غير editor. | `web/pages/file-drawer.tsx:77-79,243-253`، `src/memory/rules.ts:34-38` |
| F101 | `e` | shortcut | يدخل التعديل لو الملف محمّل والـ focus مش في input / textarea. مش بيفحص `Ctrl` / `Meta`. | `web/pages/file-drawer.tsx:122-125` |
| F102 | عداد الحجم | state | `<حجم UTF-8> / 16 KB`، أحمر فوق 16384. مش بيعطل الحفظ. | `web/pages/file-drawer.tsx:132,185` |
| F103 | زرار `احفظ` / `اعمل الملف` | button | `Kbd Ctrl S`. أثناء الطلب `بيتحفظ…` و disabled. النجاح `اتحفظ.` أو `الملف اتعمل ووصل لكل الاكونتات.` (3 ثواني)، يرجع لوضع العرض ويعيد التحميل. الحفظ من غير تغيير بيعمل نسخة جديدة برضه. | `web/pages/file-drawer.tsx:81-96,200-204` |
| F104 | `Ctrl/Cmd+S` | shortcut | بيمنع حفظ المتصفح طول ما الـ drawer مفتوح، ويحفظ لو في وضع التعديل. | `web/pages/file-drawer.tsx:109-111` |
| F105 | `PUT /file` | API call | `{Path,Content,IfVersion: "new" أو رقم}`. السيرفر: trim للـ path، `CRLF` لـ `LF`، Path من 1 لـ 200، Content أقصى 65536 حرف في الـ schema و 16384 byte فعليا. 400 `Invalid`، 404 `NotFound`، 409 `Conflict` + `CurrentVersion`. | `web/api.ts:210`، `src/dashboard/api.ts:32,148-155`، `src/memory/repository.ts:131-205` |
| F106 | validation و رسايل الـ errors | form field | مفيش validation على الـ client غير إن الـ path مش فاضي (ولو فاضي مفيش رسالة). الرسالة في footer الـ drawer: `المسار لازم يبدأ بـ / ويخلص بـ .md، من غير مسافات.`، `الـ index السيرفر بيكتبه لوحده.`، `المحتوى أكبر من 16 KB. قسّمه على أكتر من ملف.`، `المحتوى شكله فيه secret أو key، والـ memory مش بتخزن الحاجات دي.`، `فيه ملف على المسار ده، أو الملف اتغيّر بعد ما فتحته.`، `الملف مش موجود أو اتمسح.`، `حصلت مشكلة في الاتصال. جرّب تاني.`، وغيرها رسالة السيرفر كما هي. | `web/pages/file-drawer.tsx:17-27,84,100,184` |
| F107 | conflict وقت الحفظ | state | `Conflict` لملف موجود: `الملف اتغيّر بعد ما فتحته (بقى vN). مكتبتش فوقه، وتعديلك لسه هنا. انسخه وحمّل النسخة الجديدة.` الـ draft بيفضل. مفيش زرار reload أو diff أو force. `إلغاء` بيرجع للمحتوى القديم من غير ما يجيب الجديد. | `web/pages/file-drawer.tsx:98-99` |
| F108 | `إلغاء` و `Esc` و حماية الـ draft | state | `إلغاء` (ملف موجود بس) يرمي التعديل من غير سؤال. `Esc` وقت التعديل: لو متغير `confirm` بنص `تسيب التعديل من غير ما تحفظ؟` وبعدين يرجع للعرض. `Esc` في العرض أو الإنشاء يقفل الـ drawer (الإنشاء من غير سؤال). مفيش `beforeunload`، ولا حماية لو غيرت الملف أو القسم من الـ palette. | `web/pages/file-drawer.tsx:112-121,188-199` |
| F109 | إنشاء ملف: حقل `المسار` | form field | العنوان `ملف جديد`. placeholder `/folder/name.md`، datalist `<فولدر>/`. القواعد (سيرفر): يبدأ بـ `/`، ينتهي بـ `.md`، حروف (أي لغة) وأرقام و `_ - . /` بس، من غير مسافات أو `..` أو `//`، أقصى 200، ومش `/index.md`. مسار موجود = `Conflict`. بعد النجاح يفتح الملف. | `web/pages/file-drawer.tsx:55-60,211-227`، `src/memory/rules.ts:11-28` |
| F110 | النسخ: القائمة | column | `GET /file/versions?path=` (النسخة الحالية دايما موجودة، السيرفر بيحتفظ بآخر 50). سطر: checkbox `اختار vN`، `vN`، الحساب أو `من الداشبورد`، وقت نسبي (tooltip) وحجم، و tag `الحالية`. hint: `علّم على نسختين تشوف الفرق بينهم، أو على نسخة واحدة تشوف محتواها. السيرفر بيحتفظ بآخر 50 نسخة لكل ملف.` loading سطر skeleton. فاضي أو error: `مفيش نسخ محفوظة للملف ده.` | `web/pages/versions.tsx:25-31,69-122`، `src/dashboard/repository.ts:391-409` |
| F111 | معاينة نسخة واحدة | state | `GET /file/version?path=&v=` (v من 1 لـ 999999999، وإلا 404). نص خام مش markdown. فشل: `مقدرتش أجيب النسخة دي.`. مفيش loading. | `web/pages/versions.tsx:41-45,86-90`، `src/dashboard/api.ts:119-124` |
| F112 | diff بين نسختين | state | أقصى اختيارين (التالت يطرد الأقدم). زرار `قارن بالحالية` لغير الحالية. `GET /file/diff?path=&from=&to=` من الأقدم للأحدث (400 `Invalid`، 404). unified سطر بسطر، LTR، `+` و `-`، 3 سطور context، `... N unchanged lines` بالإنجليزي. أكتر من 4 مليون خلية = مسح الكل ثم إضافة الكل. header `vA ← vB` ومفتاح `اتضاف` / `اتشال`. فشل: `مقدرتش أجيب الفرق.` | `web/pages/versions.tsx:5-16,33-50,73-85,110-112`، `src/memory/diff.ts:1-83` |
| F113 | restore لنسخة | button | icon بـ title `رجّع محتوى vN` (aria `رجّع`، disabled وقت التنفيذ). confirm: `ترجّع محتوى vN؟ هيتحفظ كنسخة جديدة vM، والنسخ القديمة بتفضل زي ما هي.` يجيب المحتوى ويعمل `PUT /file` على النسخة الحالية. نجاح `رجّعت محتوى vN كنسخة جديدة.`، `Conflict` = `الملف اتغيّر من اكونت تاني. افتحه تاني وجرّب.`، غيره `مقدرتش أرجّع النسخة.`. بيستبدل أي draft مفتوح. | `web/pages/versions.tsx:52-65,113-115`، `web/pages/file-drawer.tsx:257-267` |

## 3) Relay

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| R1 | `GET /relay` | API call | من غير inputs. أقصى 200 جلسة، الأحدث `LastSeenAt` الأول. مرة واحدة عند الـ mount، من غير refresh ولا تنبيه إن فيه أكتر من 200. | `web/pages/relay.tsx:31-38`، `src/dashboard/api.ts:144`، `src/relay/repository.ts:446-497` |
| R2 | العنوان والوصف | state | `جلسات Relay` + `الجلسات اللي الكيت حفظها عشان تكمّلها من اكونت تاني. افتح أي جلسة تاخد أمر الاسترجاع.` | `web/pages/relay.tsx:52-55` |
| R3 | عداد العنوان | state | عدد الظاهر، و `…` وقت التحميل. | `web/pages/relay.tsx:53` |
| R4 | البحث | filter | من header search، client، `includes` على `Repo` + `Branch` + `Key`. مش بيشمل `LastCheckpoint.Branch` رغم إنه ممكن يكون معروض. مفيش فلاتر أو sort تانيين. | `web/pages/relay.tsx:40-43` |
| R5 | عمود `الـ repo والفرع`: الاسم | column | `RepoName(Repo)`: يشيل `http(s)://host/` أو `git@host:` و `.git`. لو فاضي `من غير repo`. | `web/pages/relay.tsx:17-20,79` |
| R6 | سطر الفرع | column | `Branch` وإلا `LastCheckpoint.Branch` وإلا `—`. | `web/pages/relay.tsx:80` |
| R7 | icon الصف | column | `cloud` لـ `Surface=Cloud`، وإلا `laptop`. لون warm لو `LastCheckpoint.Interrupted`. | `web/pages/relay.tsx:75-77` |
| R8 | عمود `من` | column | tag من `Surface`: `Claude cloud` / `terminal` / `تاني`. مخفي لما عرض الجدول 420px وأقل. | `web/pages/relay.tsx:6,84-86`، `web/app.css:373-375` |
| R9 | عمود `آخر حالة` | column | `Interrupted` = `اتقطعت` (أحمر). غير كده label الـ `Reason`: `Stop`=`وقف عادي`، `StopFailure`=`وقف بخطأ`، `PreCompact`=`قبل الضغط`، `SessionEnd`=`الجلسة خلصت` (أخضر بـ pulse). من غير checkpoint = `شغالة` (رمادي). مخفي عند 560px وأقل. | `web/pages/relay.tsx:7,87-93`، `web/app.css:367-372` |
| R10 | عمود `الحجم` | column | مجموع `Blobs[*].Bytes`. مخفي عند 680px وأقل. | `web/pages/relay.tsx:9-11,94` |
| R11 | عمود `آخر نشاط` | column | `LastSeenAt` نسبي مع tooltip كامل. مخفي عند 420px وأقل. | `web/pages/relay.tsx:95-97` |
| R12 | ضغط الصف | button | يفتح الـ drawer (بـ `Key`). مفيش اختيار ولا اختصارات جدول، والصف مش focusable. مفيش deep link. | `web/pages/relay.tsx:29,72` |
| R13 | footer | state | `N جلسة`. | `web/pages/relay.tsx:106-108` |
| R14 | loading | state | 12 صف skeleton × 5 أعمدة. | `web/pages/relay.tsx:70` |
| R15 | empty / no results | state | `مفيش جلسات محفوظة` / `أول ما الكيت يشتغل على جهاز عليه توكن فيه relay:write، الجلسات هتظهر هنا.` نفس الرسالة للبحث اللي ملوش نتايج. | `web/pages/relay.tsx:102-104` |
| R16 | error | state | toast `مقدرتش أجيب جلسات Relay.` وبعدها empty state. مفيش retry. | `web/pages/relay.tsx:34-37` |
| R17 | drawer: العنوان والـ sub | state | عرض عادي (مش wide). `RepoName`، وتحته `Branch` أو `—` (من غير fallback للـ checkpoint)، الـ surface، ووقت نسبي من غير tooltip. يتقفل بالـ X أو الـ scrim بس (`Esc` مش شغال رغم title `اقفل (Esc)`). | `web/pages/relay.tsx:110-123`، `web/ui.tsx:202` |
| R18 | fact `المفتاح` | column | `Key` (ltr). | `web/pages/relay.tsx:127-130` |
| R19 | fact `بدأت` | column | `CreatedAt` تاريخ كامل. | `web/pages/relay.tsx:131-134` |
| R20 | fact `آخر نقطة حفظ` | column | `<label الـ Reason> · <CapturedAt كامل>` أو `لسه`. `Interrupted` و `ErrorType` مش ظاهرين هنا. | `web/pages/relay.tsx:135-142` |
| R21 | fact `الـ commit` | column | أول 12 حرف من `LastCheckpoint.Head`، ويظهر بس لو موجود. | `web/pages/relay.tsx:143-148` |
| R22 | facts الـ blobs | column | سطر لكل `Kind` في `Blobs`: الاسم الخام، `Count · Bytes`. الـ facts عمودين، وعمود واحد عند 640px وأقل. | `web/pages/relay.tsx:149-156`، `web/app.css:434,460` |
| R23 | أمر الاسترجاع | state | تحت `تكمّلها من جهاز عليه الكيت`. القالب: `python3 hooks/relay.py restore <Key> --into ./resume` وبعده ` --clone <url>` لو فيه url. `url` = `CloneUrl`، ولو `null` / غايب و `Repo` بشكل `host/path` يبقى `https://<Repo>.git`، وإلا من غير `--clone`. القيم بتتحط بين `'…'` لو فيها حروف برّه `A-Za-z0-9_@%+=:,./-`. block بـ `user-select:all`. | `web/pages/relay.tsx:13-24,45,158-159`، `web/app.css:298` |
| R24 | زرار `انسخ الأمر` | button | ينسخ نفس الأمر (toast S72). | `web/pages/relay.tsx:160-163` |
| R25 | hint الـ resume | state | `أو من أي اكونت Claude مربوط بالـ connector: اطلب منه يكمّل آخر جلسة، وهو هيستخدم relay_resume.` نص بس، من غير أمر أو زرار نسخ. | `web/pages/relay.tsx:164` |
| R26 | شكل الداتا من السيرفر | API call | كل item: `Key` (8-128 حرف)، `Repo`، `CloneUrl`، `Branch`، `Surface`، `CreatedAt`، `LastSeenAt`، `Blobs{Count,Bytes,LastSeq}`، `LastCheckpoint` أو `null`. مفيش error codes خاصة على الـ client. | `web/api.ts:98-108`، `src/relay/repository.ts:82-102,129-140,492-496` |

## حاجات شكلها مش مستخدمة أو ميتة

- عرض `كود` و `نص` في الملفات (`RenderCode`، label `ملوّن`، icons `code` / `fileText`، ألوان `kind-code` / `kind-text`): كل الكتابة بتعدي على `ValidateWrite` اللي بيقبل `.md` بس (`src/memory/rules.ts:11`، `web/markdown.ts:38-42,121-130`). ممكن يوصلها بس بيانات اتكتبت في الـ DB مباشرة.
- `Stats.ThisWeek`: السيرفر بيحسبه ومفيش حد في `web/` بيقراه (`web/api.ts:65`، `src/dashboard/repository.ts:346`). عداد "الأسبوع ده" بيتحسب على الـ client.
- `IOutcome.Message` و `IOutcome.Version`: مش بيظهروا في Files (`web/pages/files.tsx:40-46`).
- `IVersion.Title`: مش معروض في قائمة النسخ (`web/pages/versions.tsx:93-120`).
- حقول راجعة من `GET /relay` ومش معروضة: `Title`، `Summary`، `ProjectSlug`، `SnapshotNote`، `Files`، `LastSeq`، `ErrorType`، وأرقام الـ `Seq` (`src/relay/repository.ts:57-75`).
- `data-row` على صفوف Relay: مفيش `useTableKeys` في الصفحة (`web/pages/relay.tsx:72`).
- methods في `DashboardRepository` الـ API مش بيناديها: `Delete`، `ListMemories`، `ListDeleted` (`src/dashboard/repository.ts:124,253,274`).
- attrs `type` / `checked` / `disabled` في الـ sanitizer: `input` مش في الـ tags المسموحة (`web/markdown.ts:115-116`).
- links بـ `#` في الـ Markdown: مسموحة بس العناوين مالهاش `id`، فمش هتنقل لمكان (`web/markdown.ts:84,116`).
- اقتراح `//` في datalist الإنشاء: لو فيه ملفات في الجذر، الفولدر `/` بيطلع `//` وده مسار السيرفر بيرفضه (`web/pages/file-drawer.tsx:223`، `src/memory/rules.ts:27`).

## حاجات مش واضحة من الكود

- هل `/dashboard/?file=…` (بـ slash) بيتفتح ولا 404: الـ redirect القديم بيولده (`src/dashboard/routes.tsx:164`)، لكن route الـ `/` تحت `app.route("/dashboard")` في Hono strict mode بيتسجل `/dashboard`، والـ e2e بيفحص الـ `Location` بس. محتاج تشغيل السيرفر وطلب الـ URL، ومعرفة لو فيه reverse proxy بيعدل الـ slash.
- الاختصارات مع keyboard layout عربي: الحروف بتتقارن بـ `Event.key`، وسلوك `Ctrl+K/A/S` بيختلف حسب المتصفح والنظام. محتاج تجربة فعلية.
- `Esc` جوه `input type=search`: هل المتصفح بيفضي النص قبل الـ blur. محتاج تجربة على كل متصفح.
- `Esc` والـ palette أو dialog النقل مفتوحين فوق الـ drawer: من ترتيب الـ listeners المفروض الـ drawer يتقفل معاهم أو بدلهم. محتاج تجربة.
- ترتيب ظهور الـ toasts والـ bulk bar والـ popover فوق بعض على الموبايل، وهل صفوف الـ grid بتتغطى. محتاج render.
- شكل `Repo` الفعلي اللي الكيت بيبعته (بـ `.git` ولا من غير)، وده بيأثر على `--clone`. محتاج داتا حقيقية من `GET /relay`.
- هل `python3 hooks/relay.py` (مسار نسبي) بيشتغل من أي مكان على جهاز المستخدم: معتمد على مكان تنصيب الكيت.
- هل `/dashboard/next` (build من `ui/dist`) هو الـ UI الجديد المقصود: السيرفر بيخدمه لو متبني (`src/dashboard/next.ts:19`)، ومحتواه برّه نطاق الجرد.

## توزيع البنود على الواجهة الجديدة (D1)

القاعدة: مفيش بند بيتشال من غير موافقة. الواجهة القديمة فاضلة على `/dashboard` لحد آخر D2، فأي بند "سؤال" تحت لسه شغال هناك.

الحالات: **زي ما هو** = نفس السلوك بمكوّن الكيت · **اتصلّح** = فجوة موثقة فوق اتقفلت · **اتغيّر** = نفس الوظيفة بشكل مختلف · **سؤال** = محتاج قرارك.

### Shell

| البنود | في الواجهة الجديدة | الحالة |
|---|---|---|
| S1 | شاشة البداية بتاعة الكيت + skeleton لكل صفحة | زي ما هو |
| S2 - S12 | القائمة الجانبية بدل الـ tabs. في D1: الملفات، Relay، التحديثات. الأربعة الباقيين (الموافقات، الاكونتات، النشاط، المحذوفات) فاضلين في القديمة لحد D2، ولهم زرار `الواجهة السابقة` فوق | اتغيّر |
| S13 - S15 | كل قائمة لها خانة بحث خاصة بيها بدل خانة واحدة مشتركة | اتغيّر |
| S16، S43 - S57 | الـ command palette (`Ctrl K`): مفيش زيه في الكيت | **سؤال 1** |
| S17، S31، S32، S52، S61، S76 | الوضع الفاتح والغامق من الإعدادات (ومعاه اللون والخط والكثافة) ومحفوظ لكل مستخدم، وشغال على الموبايل | اتصلّح (S76) |
| S18، S53، S58 - S64 | اختصارات الكيبورد العامة (`/` `?` `t` `1-6`) و dialog الاختصارات: مفيش زيهم في الكيت | **سؤال 1** |
| S19 - S21، S34، S54 | كارت المستخدم تحت القائمة وفيه الخروج. فشل الخروج بقى بيظهر رسالة | اتصلّح |
| S22، S23، S25 - S27 | صفحة الدخول والجلسة والـ redirects: السيرفر زي ما هو | زي ما هو |
| S24 | 401 بيرجّع لصفحة الدخول ومعاه `next` | زي ما هو |
| S28 - S30 | `?file=` و `?folder=` و `?new=1` في صفحة الملفات | زي ما هو |
| S33 | `/me` كل 60 ثانية (بيجدد الجلسة) + عدّاد الملفات في القائمة | زي ما هو |
| S35، S36 | نفس الـ header ونفس حدود السيرفر، وزاد timeout 30 ثانية للطلب | زي ما هو |
| S37 | دفعات 200 للمسح والنقل والاسترجاع | زي ما هو |
| S38، S39 | إشعار "نسخة جديدة" وزرار إعادة التحميل، بـ header خاص ببناء الواجهة الجديدة | زي ما هو |
| S40 - S42، S72 | الإشعارات والنسخ بمكوّن الكيت | زي ما هو |
| S65 - S68 | الـ sheets والتأكيد والقوائم والـ tooltips بتاعة الكيت: `Esc` شغال والـ focus محبوس جواها | اتصلّح |
| S69 - S71 | التاريخ النسبي والكامل، والحجم بقى فيه MB | اتصلّح |
| S73 - S79 | الـ responsive والحركة والـ focus بتوع الكيت | زي ما هو |

### Files

| البنود | في الواجهة الجديدة | الحالة |
|---|---|---|
| F1 - F6 | الجدول الذكي بحالاته، وحالة الخطأ بقى فيها `إعادة المحاولة` | اتصلّح (F3) |
| F7 - F17، F39، F40 | شجرة الفولدرات الجانبية بقت فلتر `الفولدر` (بالعدّادات، شامل الفرعي، والجذر لوحده) + chips `الكل` / `عُدّلت هذا الأسبوع` + تجميع بالفولدر | **اتغيّر، سؤال 2** |
| F18 - F25 | نفس خانة البحث: فلترة فورية على الاسم والمسار، و `Enter` للبحث في المحتوى | زي ما هو |
| F26 - F28 | فلتر الكاتب والتاريخ ومسح الفلاتر، وبقوا محفوظين في الـ URL | زي ما هو |
| F29 - F32، F59 | تنزيل tar للظاهر أو للمحدد. أكتر من 1000 ملف: الزرار بيقول الحد بدل ما الطلب يفشل | اتصلّح (F30) |
| F33، F109 | زرار `ملف جديد` و sheet الإنشاء بنفس قواعد المسار | زي ما هو |
| F34 - F37 | التحديد وتحديد الكل، وتنضيف التحديد مع الفلترة. `Shift+click` للمدى لو الجدول الذكي بيدعمه، وإلا يتسجل هنا | زي ما هو |
| F38، F41 - F45 | نفس الأعمدة والترتيب (الافتراضي الأحدث أولًا)، وزاد إخفاء وترتيب الأعمدة لكل مستخدم | زي ما هو |
| F46، F74 - F79 | الصف بيفتح sheet الملف، و `?file=` بيفتحه مباشرة | زي ما هو |
| F47 | العدّ، وتنبيه `أول 5000 فقط` | زي ما هو |
| F48 - F56، F101 | اختصارات الجدول (`j k x Enter Delete n Esc Ctrl+A`) و `e` للتعديل | **سؤال 1** |
| F57 - F61 | شريط المحدد: نقل، تنزيل، مسح، إلغاء | زي ما هو |
| F62 - F66، F83 | المسح من غير تأكيد ومعاه `تراجع` 8 ثواني | زي ما هو |
| F67 - F73، F81 | النقل في sheet صغير بنفس القواعد والرسايل | زي ما هو |
| F80، F100، F102 - F107 | التعديل: textarea، عدّاد 16 KB، `Ctrl+S`، رسايل الأخطاء، والـ conflict بيحافظ على التعديل | زي ما هو |
| F84، F108 | القفل وفيه تعديل مش محفوظ بقى بيسأل الأول | اتصلّح |
| F82 | تنزيل الملف `.md` | زي ما هو |
| F85 - F88 | tabs: المحتوى، النسخ، السجل | زي ما هو |
| F89 - F99 | العرض: معروض / النص الأصلي، Markdown بنفس المكتبات ونفس قوايم الـ sanitizer، الصور كـ link، تلوين الكود. دبل كليك يدخل التعديل | زي ما هو |
| F110 - F113 | النسخ: القائمة، المعاينة، الفرق بين نسختين، `قارن بالحالية`، والاسترجاع بتأكيد | زي ما هو |

### Relay

| البنود | في الواجهة الجديدة | الحالة |
|---|---|---|
| R1 - R16 | الجدول الذكي بنفس الأعمدة، وزاد العنوان والمشروع وعدد الملفات. حالة الخطأ فيها `إعادة المحاولة` | اتصلّح (R16) |
| R17 - R22 | sheet الجلسة بنفس البيانات، وزاد: نقط الحفظ، الملفات والـ diff، المحادثة صفحة صفحة، وحالة "مشفّرة على جهازك" | زي ما هو + جديد |
| R23، R24 | أمر الاسترجاع بقى من السيرفر بلينك مؤقت (15 دقيقة، 3 مرات) بطريقتين: بالكيت، وبـ `git` و `curl` بس. النص الثابت `python3 hooks/relay.py restore …` اتشال | اتغيّر |
| R25 | تلميح `relay_resume` | زي ما هو |
| جديد | حذف جلسة كاملة بتأكيد بكتابة اسمها | جديد |

### أسئلة محتاجة قرارك

1. **الـ command palette واختصارات الكيبورد** (S16، S18، S43 - S64، F48 - F56، F101): مش موجودين في الكيت. نبنيهم كجزء جديد في D2، ولا نشيلهم؟
2. **شجرة الفولدرات الجانبية** (F7 - F17): الوظيفة كلها موجودة في فلتر الفولدر والتجميع. نكتفي بكده، ولا نبني لوحة شجرة كجزء جديد؟
3. **الحاجات الميتة** (قسم "شكلها مش مستخدمة" فوق): عرض `كود` و `نص` اللي مفيش ملف بيوصلهم، و `Stats.ThisWeek`، و methods مش متنادية. اقتراحي ما تتنقلش للواجهة الجديدة.
