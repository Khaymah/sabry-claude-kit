# جرد features الداشبورد الحالي: Pending و Accounts و Activity و Deleted وصفحات السيرفر

المسارات كلها نسبة لـ `/home/user/shared-memory-d1c/server`. الجرد من قراءة الكود بس، من غير تشغيل. الـ Shell و Files و Relay في `2026-12-30-dashboard-inventory-d1.md`.

## الملخص

| الجزء | الصفوف | المدى |
|---|---|---|
| Pending | 41 | P1 .. P41 |
| Accounts | 44 | A1 .. A44 |
| Activity | 22 | V1 .. V22 |
| Deleted | 27 | D1 .. D27 |
| صفحات السيرفر | 37 | L1 .. L37 |
| الإجمالي | 171 | |

## 1) Pending (مستني موافقتك)

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| P1 | header الصفحة | state | `مستني موافقتك` + count pill بعدد الصفوف **بعد الفلترة** (`…` وقت التحميل) + سطر `تغييرات من اكونتات في وضع المراجعة. محدش يشوفها غير لما توافق.` | `web/pages/pending.tsx:113-118` |
| P2 | تحميل القائمة | API call | `GET /pending` يرجع `Items[{Id,Account,AccountRevoked,Action,Path,BaseVersion,CurrentVersion,Stale,CreatedAt}]`. مرة عند الـ mount وبعد كل قرار بس. مفيش polling للقائمة (الـ badge بس هو اللي بيتحدث كل 60 ثانية). | `web/api.ts:215`، `web/pages/pending.tsx:27-35` |
| P3 | قواعد السيرفر للقائمة | API call | تغييرات المستخدم اللي حالتها `Pending` بس، بالأقدم الأول، **من غير limit ولا pagination**. أي session داخلة + header `X-Requested-With: dashboard`، ومفيش roles. التغييرات بتيجي من الاكونتات اللي صلاحيتها `Review` بس. | `src/dashboard/api.ts:111-119,277`، `src/memory/review.ts:31,77-82`، `src/memory/repository.ts:441-460` |
| P4 | تغيير أحدث بيلغي القديم | state | لو نفس الاكونت كتب نفس الـ path تاني، القديم بيبقى `Superseded` والجديد بـ `Id` جديد. فتح القديم أو الموافقة عليه بيرجع "مش موجود". | `src/memory/repository.ts:392-439`، `src/memory/review.ts:117` |
| P5 | loading | state | 12 صف skeleton، 6 أعمدة. | `web/pages/pending.tsx:145`، `web/ui.tsx:254-268` |
| P6 | فشل التحميل | state | بيتبلع ويظهر كأن القائمة فاضية (`مفيش حاجة مستنياك`). مفيش رسالة ولا retry. | `web/pages/pending.tsx:30` |
| P7 | empty states | state | القائمة فاضية: `مفيش حاجة مستنياك` + `أي تغيير من اكونت في وضع المراجعة هيظهر هنا.` البحث من غير نتيجة: `مفيش تغيير يطابق البحث`. icon `approve`. | `web/pages/pending.tsx:188-190` |
| P8 | بحث | filter | الـ header search على `Path` و `Account` (client، `trim` + lowercase، substring). | `web/pages/pending.tsx:49-52` |
| P9 | ترتيب | filter | أعمدة قابلة للترتيب: `الملف`، `نوع التغيير`، `من اكونت`، `اتكتب`. الافتراضي `اتكتب` تصاعدي (الأقدم فوق). ضغطة على نفس العمود تعكس، وعمود تاني يبدأ تصاعدي. `aria-sort` + سهم. `نوع التغيير` بيترتب بالقيمة الإنجليزي (`Create` / `Delete` / `Update`). `النسخة` مش بتترتب. | `web/pages/pending.tsx:25,53,101-108,137-141`، `web/table.tsx:97-120` |
| P10 | عمود `الملف` | state | `Path` كامل (ltr) + icon `files`. | `web/pages/pending.tsx:161-171` |
| P11 | تحذير stale في الصف | state | `الملف اتغيّر بعد التغيير ده، الموافقة هتفشل`. الشرط من السيرفر: `Create` والـ path بقى فيه ملف، أو غير كده والملف بقى ID تاني أو version تانية. | `web/pages/pending.tsx:168`، `src/memory/review.ts:19-28` |
| P12 | عمود `نوع التغيير` | state | `ملف جديد` / `تعديل` / `مسح` بلون لكل نوع (أخضر / أزرق / أحمر). | `web/pages/pending.tsx:10,172-174`، `web/app.css:184-187` |
| P13 | عمود `من اكونت` | state | `Label` الاكونت + tag أحمر `اتلغى` لو `AccountRevoked`. | `web/pages/pending.tsx:175-178` |
| P14 | عمود `النسخة` | state | `v<BaseVersion>`، أو `new` لو `null`. | `web/pages/pending.tsx:179` |
| P15 | عمود `اتكتب` | state | تاريخ نسبي، والتاريخ الكامل في الـ tooltip. | `web/pages/pending.tsx:180-182` |
| P16 | footer | state | `<n> تغيير` (بعد الفلترة). | `web/pages/pending.tsx:192-194` |
| P17 | الضغط على الصف | button | يحط الـ cursor على الصف ويفتح drawer الـ diff. الصف المفتوح متعلّم. | `web/pages/pending.tsx:149-157`، `web/app.css:160` |
| P18 | اختيار الصفوف | button | checkbox لكل صف (aria `حدد <path>`)، `Shift` + ضغطة = range من آخر صف اتعلّم. الضغط على الـ checkbox مش بيفتح الـ drawer. | `web/pages/pending.tsx:158-160`، `web/table.tsx:22-36`، `web/ui.tsx:166-182` |
| P19 | حدد الكل | button | checkbox في الـ header (`حدد الكل`) بحالة mixed. بيحدد الصفوف الظاهرة بس. | `web/pages/pending.tsx:134-136`، `web/table.tsx:38-48` |
| P20 | التحديد مع الفلترة | state | أي صف يختفي (بحث أو reload) بيتشال من التحديد نهائي، ومش بيرجع لما البحث يتمسح. | `web/table.tsx:17-20` |
| P21 | زرار `وافق على الكل` | button | primary في الـ toolbar. بيوافق على **الصفوف الظاهرة بعد البحث بس**، من غير أي confirm (ما عدا حالة الاكونت الملغي). disabled لو مفيش صفوف أو `Busy`. | `web/pages/pending.tsx:124-127` |
| P22 | زرار `ارفض الكل` | button | ghost. بيرفض الصفوف الظاهرة **من غير confirm**، والرفض مفيهوش undo. | `web/pages/pending.tsx:120-123`، `src/memory/review.ts:152-179` |
| P23 | BulkBar | button | يظهر مع أي تحديد: `<n> محدد`، `وافق`، `ارفض` (الاتنين disabled مع `Busy`)، و X `إلغاء التحديد`. من غير confirm. | `web/pages/pending.tsx:195-204`، `web/ui.tsx:270-283` |
| P24 | confirm الاكونت الملغي | button | لو الموافقة فيها تغييرات من اكونت ملغي: `confirm()` من المتصفح `تغيير واحد من اكونت اتلغى. توافق عليهم برضه؟` أو `<n> تغييرات …`. لأ = **العملية كلها** بتتلغي (حتى الصفوف السليمة). أيوه = `Force:true` للطلب كله. | `web/pages/pending.tsx:60-65` |
| P25 | API الموافقة | API call | `POST /pending/approve {Ids,Force}` دفعات 200. السيرفر بيطبقهم واحد واحد (كل واحد في transaction) ويرجع `Results[{Id,Ok,Path?,Error?,Message?}]`. `Ids` من 1 لـ 200 UUID. | `web/api.ts:217`، `src/dashboard/api.ts:45,286-296`، `web/api.ts:190-196` |
| P26 | رفض السيرفر للموافقة | state | `Forbidden` لاكونت ملغي من غير `Force`، `Conflict` لو الملف اتغيّر (مفيش overwrite)، `NotFound` لو اتقرر أو الملف اتمسح. **الـ UI مش بيعرض الـ `Error` ولا الـ `Message`**. | `src/memory/review.ts:117-135`، `web/pages/pending.tsx:12-17` |
| P27 | API الرفض | API call | `POST /pending/reject {Ids}` دفعات 200. النتيجة `Results[{Id,Ok,Error?,Message?}]`. الرفض بيتسجل في النشاط. | `web/api.ts:218`، `src/dashboard/api.ts:298-308`، `src/memory/review.ts:152-179` |
| P28 | toast النتيجة | state | كله نجح: `تغيير واحد اتوافق عليهم واتنشروا.` / `<n> تغييرات …`، وفي الرفض `… اترفضوا.` فشل جزئي: `<ok> <اتوافق…>، و<failed> مقدرتش (اتغيّروا أو اتشالوا).` success لو `Ok>0` وإلا danger. | `web/pages/pending.tsx:12-17,69` |
| P29 | بعد القرار | state | يقفل الـ drawer لو التغيير المفتوح ضمن المطلوب (حتى لو فشل)، يفضي التحديد، يعيد تحميل القائمة، ويحدّث عدادات الـ shell. `Busy` بيمنع طلب تاني. | `web/pages/pending.tsx:59,70-73,77` |
| P30 | خطأ الطلب كله | state | `حصلت مشكلة. جرّب تاني.` من غير reload، حتى لو دفعات قبلها اتنفذت فعلا. | `web/pages/pending.tsx:74-76` |
| P31 | drawer: الفتح والـ diff | API call | `GET /pending/:id` يرجع `{Change,Diff[]}` (الـ UI بيقرا `Diff` بس). skeleton 3 سطور وقت التحميل. drawer عريض (760px). | `web/pages/pending.tsx:37-47,206-209,237-245`، `src/dashboard/api.ts:279-284`، `web/api.ts:216` |
| P32 | drawer: التغيير اختفى | state | أي error من الـ diff: يقفل الـ drawer، toast `التغيير ده مبقاش مستني.`، ويعيد تحميل القائمة. | `web/pages/pending.tsx:42-46` |
| P33 | drawer: header | state | العنوان `Path` (أو `…`) + badge النوع + الاكونت + التاريخ النسبي. من غير tag `اتلغى` ولا رقم النسخة. | `web/pages/pending.tsx:210-219` |
| P34 | شكل الـ diff | state | سطور `+` أخضر، `-` أحمر بشطب، و 3 سطور context والباقي `... <n> unchanged lines` (إنجليزي). `pre` بـ `dir="ltr"`، من غير render للـ Markdown. | `web/pages/versions.tsx:5-16`، `src/memory/diff.ts:45-83`، `web/app.css:262-266` |
| P35 | الـ diff مقارنة بإيه | state | بالمحتوى **الحالي** للملف (مش الـ base). `Create` = كله إضافة، `Delete` = كله حذف. في الملفات الكبيرة المختلفة جدا بيطلع حذف كله وبعدين إضافة كله. | `src/memory/review.ts:88-94`، `src/memory/diff.ts:1,16-21` |
| P36 | drawer: تحذير stale | state | `الملف اتغيّر بعد ما التغيير ده اتكتب، فالموافقة هتترفض. ارفضه أو خلّي الاكونت يكتب تاني.` زرار `وافق` **مش** disabled. | `web/pages/pending.tsx:223,229` |
| P37 | drawer: أزرار القرار | button | `ارفض` (kbd `r`) و `وافق` (kbd `a`)، disabled مع `Busy`. بعد القرار الـ drawer بيتقفل، مفيش انتقال للتغيير اللي بعده. | `web/pages/pending.tsx:220-235,70` |
| P38 | drawer: مفاتيح `a` `r` | shortcut | `a` يوافق و `r` يرفض التغيير المفتوح فورا. **من غير أي فحص للـ typing ولا للـ modifiers**: `Ctrl+A` يوافق، `Ctrl+R` يرفض، والكتابة في الـ search أو الـ palette والـ drawer مفتوح بتنفذ قرار. | `web/pages/pending.tsx:89-98` |
| P39 | drawer: القفل | shortcut | `Esc` أو X أو الـ scrim. | `web/pages/pending.tsx:92,208`، `web/ui.tsx:191,202` |
| P40 | مفاتيح الجدول | shortcut | `j`/`↓` و `k`/`↑` cursor (مع scroll)، `x`/`Space` تحديد (مع `Shift` = range)، `Ctrl/Cmd+A` كل الظاهر، `Enter` يفتح الـ drawer، `Esc` يلغي التحديد. متعطلة مع الـ drawer وأثناء الكتابة ومع `Alt`. `Delete` و `n` مش متفعلين هنا. | `web/pages/pending.tsx:81-87`، `web/table.tsx:54-93` |
| P41 | responsive الأعمدة | state | حسب عرض الجدول: `من اكونت` (ومعاه tag `اتلغى`) بيختفي تحت 820px، `النسخة` تحت 680، النوع والتاريخ تحت 420. | `web/app.css:358-375`، `web/pages/pending.tsx:139-141` |

## 2) Accounts (الاكونتات)

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| A1 | header الصفحة | state | `الاكونتات` + count pill بعدد الصفوف الظاهرة (`…` وقت التحميل). | `web/pages/accounts.tsx:227-230` |
| A2 | تحميل القائمة | API call | `GET /accounts` يرجع `Items[{Id,Label,Scope,Client,TokenScopes,ExpiresAt,CreatedAt,LastUsedAt,RevokedAt}]`. عند الـ mount وبعد revoke أو إنشاء token. مفيش polling. | `web/api.ts:219`، `web/pages/accounts.tsx:160-168` |
| A3 | قواعد السيرفر | API call | اتصالات المستخدم (OAuth + kit tokens) **بما فيها الملغية**، بالأحدث إنشاء، من غير limit. `Client` من `OAuthClients.ClientName`، و `TokenScopes`/`ExpiresAt` من `AccessTokens`. أي session داخلة، مفيش roles. | `src/dashboard/api.ts:310`، `src/auth/connections.ts:19-35` |
| A4 | loading / فشل | state | skeleton 7 أعمدة. الفشل بيتبلع ويظهر كـ empty. | `web/pages/accounts.tsx:162-163,262` |
| A5 | empty state | state | `مفيش اكونتات` + `اربط connector من Claude، أو اعمل توكن للكيت.` نفس الرسالة لو البحث من غير نتيجة أو كلهم ملغيين ومخفيين. | `web/pages/accounts.tsx:318` |
| A6 | الملغيين مخفيين | filter | افتراضيا الصفوف اللي فيها `RevokedAt` مش ظاهرة. | `web/pages/accounts.tsx:154,181` |
| A7 | chip `اللي اتلغوا (n)` | filter | يظهر بس لو `n>0`. يضيف الملغيين للقائمة (مش بيعرضهم لوحدهم)، `active` لما يتفعل. `n` مش متأثر بالبحث. | `web/pages/accounts.tsx:186,231-237` |
| A8 | بحث | filter | على `Label` و `Client`. | `web/pages/accounts.tsx:171,181` |
| A9 | ترتيب | filter | `الاسم`، `النوع`، `آخر استخدام`، `اتربط`. الافتراضي `آخر استخدام` تنازلي. عمود جديد يبدأ تصاعدي. اللي `LastUsedAt` فاضي دايما في الآخر. `الصلاحية` و `الحالة` مش بيترتبوا. | `web/pages/accounts.tsx:158,172-182,213-220`، `web/table.tsx:113-120` |
| A10 | عمود `الاسم` | state | `Label` وتحته `Client`، ولو فاضي: `sabry-kit` للتوكن أو `connector` لـ OAuth. icon `key` (لون warm) أو `shield`. | `web/pages/accounts.tsx:277-287` |
| A11 | عمود `النوع` | state | `توكن كيت` لو `TokenScopes` موجودة، وإلا `OAuth`. | `web/pages/accounts.tsx:19-21,288-290` |
| A12 | صلاحية OAuth | state | tag واحد: `قراءة بس` / `قراءة وكتابة` / `كتابة بموافقتك`. | `web/pages/accounts.tsx:9,301` |
| A13 | صلاحية توكن الكيت | state | tag لكل scope: `context:read`=`يقرا`، `lessons:write`=`يكتب دروس`، `relay:write`=`يرفع Relay`، `relay:read`=`يكمّل Relay`، `kit:read`=`يقرا المشاريع`، `kit:write`=`يكتب للكيت`. scope مش معروف بيظهر باسمه. | `web/pages/accounts.tsx:10-17,292-299` |
| A14 | `آخر استخدام` / `اتربط` | state | نسبي + tooltip كامل، `لسه` لو فاضي. السيرفر بيحدّث `LastUsedAt` مرة في الدقيقة بحد أقصى. | `web/pages/accounts.tsx:304-309`، `src/auth/access-tokens.ts:81-88` |
| A15 | عمود `الحالة` | state | `اتلغى` (أحمر) لو `RevokedAt`، `انتهى` (باهت) لو `ExpiresAt` عدّى، وإلا `شغال` (أخضر بـ pulse). تاريخ الانتهاء نفسه **مش معروض**. | `web/pages/accounts.tsx:23-27,310-312` |
| A16 | انتهاء التوكن sliding | state | التوكن 365 يوم، ولو اتستخدم وفاضل أقل من 30 يوم بيتمد 365 تاني. | `src/auth/access-tokens.ts:8-10,78-80` |
| A17 | صف ملغي | state | الصف كله باهت (`dim`). | `web/pages/accounts.tsx:271`، `web/app.css:160` |
| A18 | footer | state | `<n> اكونت`. | `web/pages/accounts.tsx:320-322` |
| A19 | الضغط على الصف | button | **بيعلّم/يشيل التحديد** (مفيش drawer ولا تفاصيل). | `web/pages/accounts.tsx:272` |
| A20 | التحديد | button | checkbox (`حدد <label>`) + `Shift` للـ range + `حدد الكل` بحالة mixed. الملغي ممكن يتحدد. المخفي بيتشال من التحديد. | `web/pages/accounts.tsx:251,274-276`، `web/table.tsx:17-52` |
| A21 | BulkBar `الغي الربط` | button | danger. يفتح dialog التأكيد للمحدد **غير الملغي** بس. لو المحدد كله ملغي الزرار مش بيعمل حاجة ومن غير رسالة. | `web/pages/accounts.tsx:190-193,323-328` |
| A22 | dialog الإلغاء | button | العنوان `تلغي الاكونت ده؟` أو `تلغي <n> اكونتات؟`، النص `الإلغاء مش بيرجع. الاكونت هيفقد الوصول فورًا ومحتاج يتربط من الأول.` + قائمة بالأسماء. أزرار `لأ` و `الغي` (disabled مع `Busy`). القفل بـ X / scrim / `لأ`، ومفيش `Esc`. | `web/pages/accounts.tsx:221,330-352`، `web/ui.tsx:216-239` |
| A23 | API الإلغاء | API call | `POST /accounts/revoke {Ids}` دفعات 200 (1 لـ 200 UUID). يرجع `Results[{Id,Ok}]` من غير سبب للفشل. | `web/api.ts:220`، `src/dashboard/api.ts:44,312-319` |
| A24 | أثر الإلغاء | state | `RevokedAt` على الاتصال + إلغاء كل OAuth tokens، وتوكن الكيت بيترفض. الصف مش بيتمسح. تغييراته المستنية بتفضل في Pending ومحتاجة `Force`. عداد الـ badge = الاتصالات غير الملغية (حتى المنتهية). | `src/auth/connections.ts:38-61`، `src/auth/access-tokens.ts:66-75`، `src/dashboard/repository.ts:350-352` |
| A25 | بعد الإلغاء | state | `الاكونت اتلغى هو وكل التوكنز بتاعته.` أو `<n> اكونتات اتلغت.` (success حتى لو `n=0`)، يقفل الـ dialog، يفضي التحديد، يعيد التحميل ويحدّث العدادات. | `web/pages/accounts.tsx:199-205` |
| A26 | فشل الإلغاء | state | `حصلت مشكلة. جرّب تاني.` والـ dialog يفضل مفتوح. | `web/pages/accounts.tsx:206-207` |
| A27 | مفاتيح الصفحة | shortcut | `j k ↑ ↓ x Space Ctrl+A Esc` زي الجدول، `Delete` أو `#` يفتح تأكيد الإلغاء، `n` يفتح `توكن جديد`. متعطلة مع أي dialog من الاتنين. `Enter` ملوش أثر. | `web/pages/accounts.tsx:188`، `web/table.tsx:54-93` |
| A28 | زرار `توكن جديد` | button | primary بـ icon `key`. يفتح dialog `توكن جديد للكيت`. | `web/pages/accounts.tsx:239-244,61` |
| A29 | اختيار `فين هيشتغل` | form field | radiogroup: `جهازي` (الافتراضي) / `Claude cloud`. | `web/pages/accounts.tsx:108-117` |
| A30 | حقل `اسم يفكّرك بيه` | form field | إلزامي، `maxLength 60`، placeholder `اللابتوب` أو `cloud sessions`. `Enter` يعمل التوكن. focus تلقائي. | `web/pages/accounts.tsx:118-129`، `web/ui.tsx:220-221` |
| A31 | toggle الدروس | form field | `يكتب الدروس اللي بيتعلمها في الذاكرة`، افتراضيا on. | `web/pages/accounts.tsx:32,130-133` |
| A32 | toggle Relay | form field | `Relay: يرفع الجلسات ويكمّل جلسات اكونتات تانية`، للجهاز بس، افتراضيا on. | `web/pages/accounts.tsx:33,134-139` |
| A33 | hint حسب النوع | state | cloud: `التوكن ده يرفع Relay ومش بيقرا جلسات حد ولا بيكتب الـ profile، عشان الـ cloud مش جهازك.` جهاز: `أسهل: شغّل relay.py login على الجهاز وهو يعمل التوكن لوحده من غير نسخ.` | `web/pages/accounts.tsx:140-144` |
| A34 | الاختيارات بين الفتحات | state | الاسم والنتيجة بيتصفّروا عند الفتح. النوع والـ toggles بيفضلوا زي آخر مرة طول ما الصفحة مفتوحة. | `web/pages/accounts.tsx:37-42` |
| A35 | أزرار الـ form | button | `إلغاء` و `اعمل التوكن` (disabled لو الاسم فاضي أو `Busy`). | `web/pages/accounts.tsx:68-76` |
| A36 | API الإنشاء | API call | `POST /tokens {Label,Kind,Write,Relay}` (`Relay` بيتبعت `false` للـ cloud). يرجع `{Label,Token,Scopes,Env}`، والـ UI بيعرض `Token` أو `Env` بس. | `web/api.ts:221-222`، `web/pages/accounts.tsx:48`، `src/dashboard/api.ts:321-333` |
| A37 | قواعد الـ scopes | API call | `context:read` دايما. `kit:read` للجهاز. `Write`: `lessons:write` (+`kit:write` للجهاز). cloud: `relay:write` بس. جهاز مع `Relay`: `relay:write`+`relay:read`. `Label` بعد trim من 1 لـ 60 من غير control chars. | `src/dashboard/api.ts:30,46-51,323-330` |
| A38 | فشل الإنشاء | state | أي error: `مقدرتش أعمل التوكن. الاسم لازم يكون 60 حرف بالكتير.` | `web/pages/accounts.tsx:50-51` |
| A39 | عرض التوكن مرة واحدة | state | العنوان `التوكن جاهز` + تحذير `التوكن ده مش هيظهر تاني. انسخه دلوقتي.` والقيمة في `pre` بـ `user-select:all`. | `web/pages/accounts.tsx:61,80-85,98`، `web/app.css:297-299` |
| A40 | نتيجة الجهاز | button | label `التوكن` + `انسخ التوكن` (toast `اتنسخ.` أو رسالة المنع). | `web/pages/accounts.tsx:95-103`، `web/ui.tsx:449-456` |
| A41 | نتيجة الـ cloud | button | `حطّ السطرين دول في environment variables بتاعة Claude cloud` + سطرين (`SABRY_KIT_SHARED_MEMORY_URL` و `SABRY_KIT_SHARED_MEMORY_TOKEN`) + `انسخ السطرين`. | `web/pages/accounts.tsx:86-94`، `src/dashboard/api.ts:331` |
| A42 | قفل dialog النتيجة | button | `خلاص نسخته` أو X أو الـ scrim، **من غير تأكيد**، والتوكن بيضيع (الاتصال بيفضل موجود). | `web/pages/accounts.tsx:63-66`، `web/ui.tsx:226-230` |
| A43 | بعد الإنشاء | state | القائمة بتتحمل تاني من ورا الـ dialog. **عداد الـ shell مش بيتحدث** غير مع الـ polling. | `web/pages/accounts.tsx:48-49,353` |
| A44 | responsive الأعمدة | state | `الصلاحية` بيختفي تحت 1000px، `اتربط` تحت 820، **`الحالة` تحت 560**، `النوع` و `آخر استخدام` تحت 420. | `web/app.css:358-375` |

## 3) Activity (النشاط)

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| V1 | header الصفحة | state | `النشاط` + count pill بعدد الصفوف المحمّلة بعد الفلترة. | `web/pages/activity.tsx:80-83` |
| V2 | تحميل أول صفحة | API call | `GET /activity?reads=1&before=<cursor>` يرجع `Items[{Id,Action,Version,CreatedAt,Path,Account,FromReview}]` و `Next`. من غير `before` في الأول. مفيش polling. | `web/api.ts:206-207`، `web/pages/activity.tsx:44-61` |
| V3 | حجم الصفحة والترتيب | API call | 100 حدث، بالأحدث (`CreatedAt` ثم `Id`). `Next` = `<timestamp microseconds>\|<uuid>`. cursor غلط = أول صفحة من غير error. للمستخدم الحالي بس. | `src/dashboard/repository.ts:76,423-450`، `src/dashboard/api.ts:164-169` |
| V4 | زرار `هات أقدم` | button | يظهر لو `Next`، بيضيف على القديم. disabled ونصه `بيحمّل…` أثناء التحميل. مفيش infinite scroll. | `web/pages/activity.tsx:167-173,48` |
| V5 | chip `القراءات كمان` | filter | افتراضيا القراءات مستبعدة من السيرفر. التفعيل يصفّر القائمة ويحمّل من الأول. `aria-pressed`. | `web/pages/activity.tsx:39,58-61,105-108`، `src/dashboard/repository.ts:441` |
| V6 | menu `الاكونت` | filter | `كل الاكونتات` + أسماء الاكونتات الموجودة في المحمّل بس (مترتبة). `null` = `من الداشبورد`. label الزرار = المختار. single select، client. | `web/pages/activity.tsx:19,63,85-94` |
| V7 | menu `نوع الحركة` | filter | `كل الحركات` + الأنواع الموجودة في المحمّل بس بترتيب ظهورها. | `web/pages/activity.tsx:64,95-104` |
| V8 | الفلاتر مع القراءات / الصفحات | state | الفلاتر مش بتتصفّر لما القراءات تتغير (فلتر `قرا` يفضل ويطلع فاضي). الفلترة على المحمّل بس، فلازم `هات أقدم` للأقدم. | `web/pages/activity.tsx:40-41,58-61,65-73` |
| V9 | بحث | filter | على `Path` و `Account`. كلمة `من الداشبورد` مش بتتطابق. | `web/pages/activity.tsx:66,71` |
| V10 | من غير ترتيب ولا تحديد | state | مفيش sort ولا checkboxes ولا اختصارات جدول ولا export. | `web/pages/activity.tsx:113-122` |
| V11 | loading / empty | state | skeleton 5 أعمدة. فاضي (لأي سبب): `مفيش نشاط يطابق الفلاتر`. | `web/pages/activity.tsx:124,166` |
| V12 | فشل التحميل | state | toast `مقدرتش أجيب النشاط.` واللي كان محمّل بيفضل (أو empty). | `web/pages/activity.tsx:50-52` |
| V13 | عناوين الأيام | state | صف لكل يوم: `النهارده` / `امبارح` / اسم اليوم + الرقم + الشهر (من غير سنة)، بتوقيت المتصفح. | `web/pages/activity.tsx:17,21-28,125-132` |
| V14 | عمود `الوقت` | state | الساعة بس، والتاريخ الكامل في الـ tooltip. | `web/pages/activity.tsx:18,143-145` |
| V15 | عمود `الحركة` | state | `Create`=`عمل ملف`، `Update`=`عدّل`، `Delete`=`مسح`، `Restore`=`رجّع`، `Read`=`قرا`، `Propose`=`اقترح تغيير`، `Approve`=`وافقت`، `Reject`=`رفضت`. لون لكل نوع. | `web/pages/activity.tsx:6-15,146-148`، `web/app.css:185-187,426-429` |
| V16 | عمود `الملف` | state | `Path` (ltr)، و `null` = `ملف اتشال نهائي` والصف باهت. | `web/pages/activity.tsx:138,152` |
| V17 | علامة المراجعة | state | سطر صغير `عن طريق المراجعة` لو `FromReview`. | `web/pages/activity.tsx:153`، `src/dashboard/repository.ts:431` |
| V18 | عمود `مين` | state | اسم الاكونت، أو `من الداشبورد` بنقطة خضرا. `وافقت`/`رفضت` دايما من الداشبورد. | `web/pages/activity.tsx:157-159`، `src/memory/review.ts:140-147,169-176` |
| V19 | عمود `النسخة` | state | `v<n>`. في الاقتراح/الرفض هي الـ base (`v0` لملف جديد). | `web/pages/activity.tsx:160`، `src/memory/review.ts:175`، `src/memory/repository.ts:431-437` |
| V20 | الضغط على الصف | nav | يفتح الملف (`/dashboard?file=<path>`) لو فيه `Path` والحركة مش `Delete`/`Propose`/`Reject`. ملف اتمسح أو اتنقل بعدها بيتفتح على path مبقاش موجود. الصفوف مش قابلة للـ focus بالكيبورد. | `web/pages/activity.tsx:30-33,139-141` |
| V21 | footer | state | `<n> حركة · آخرها <نسبي>`. "آخرها" من أول عنصر محمّل حتى لو الفلتر مخبيه. | `web/pages/activity.tsx:175-179` |
| V22 | responsive الأعمدة | state | `مين` بيختفي تحت 820px، `النسخة` تحت 680، `الحركة` تحت 420. | `web/app.css:358-375`، `web/pages/activity.tsx:116-120` |

## 4) Deleted (المحذوفات)

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| D1 | header الصفحة | state | `المحذوفات` + count pill + `الملفات الممسوحة بتفضل هنا 30 يوم وبعدين بتتشال نهائي.` | `web/pages/deleted.tsx:9,100-106` |
| D2 | تحميل القائمة | API call | `GET /deleted` يرجع `Items[{Id,Path,Title,Version,DeletedAt,DeletedBy}]`. عند الـ mount وبعد الاسترجاع. | `web/api.ts:223`، `web/pages/deleted.tsx:19-27` |
| D3 | قواعد السيرفر | API call | محذوفات المستخدم من غير `/index.md`، بالأحدث مسحا، **أقصى 5000 من غير علامة truncation**. `DeletedBy` = آخر اتصال كتب (اللي مسح). | `src/dashboard/api.ts:335`، `src/dashboard/repository.ts:261-272,356-363,9` |
| D4 | المسح النهائي | state | job يومي (04:15 بتوقيت القاهرة) بيمسح اللي عدّى عليه 30 يوم، ومعاه النسخ والأحداث (cascade). مفيش زرار مسح نهائي ولا "فضّي السلة" في الـ UI. | `src/memory/purge.ts:4-25`، `scripts/ops-systemd/shared-memory-purge.timer:4-6`، `src/db/schema.ts:205,233-235` |
| D5 | loading / فشل | state | skeleton 6 أعمدة. الفشل بيظهر كأنها فاضية. | `web/pages/deleted.tsx:21-22,123` |
| D6 | empty states | state | `مفيش محذوفات` أو `مفيش حاجة تطابق البحث`، icon `trash`. | `web/pages/deleted.tsx:165` |
| D7 | بحث | filter | على `Path` و `Title`. | `web/pages/deleted.tsx:35,38` |
| D8 | ترتيب | filter | `الاسم` (Title)، `الفولدر` (بيرتب بالـ path كله)، `اتمسح من`، `اتمسح`. الافتراضي `اتمسح` تنازلي. `null` في `اتمسح من` في الآخر. | `web/pages/deleted.tsx:17,36,39,83-90,115-118` |
| D9 | عمود `الاسم` | state | `Title` وتحته اسم الملف (ltr) + icon باهت. | `web/pages/deleted.tsx:139-149` |
| D10 | عمود `الفولدر` | state | chip بالفولدر (مش clickable). | `web/pages/deleted.tsx:150-152`، `web/ui.tsx:87-90` |
| D11 | عمود `اتمسح من` | state | اسم الاكونت أو `من الداشبورد`. | `web/pages/deleted.tsx:153-155` |
| D12 | عمود `اتمسح` | state | نسبي + tooltip كامل. | `web/pages/deleted.tsx:156-158` |
| D13 | عمود `هيتشال نهائي` | state | `النهارده` / `بكرة` / `بعد <n> يوم`، محسوب على الـ client (ceil، و 30 ثابتة في الكود). مش بيترتب. | `web/pages/deleted.tsx:92-95,119,159` |
| D14 | footer | state | `<n> ملف ممسوح`. | `web/pages/deleted.tsx:167-169` |
| D15 | التحديد | button | checkbox (`حدد <Title>`) + `Shift` range + `حدد الكل`. | `web/pages/deleted.tsx:112-114,136-138`، `web/table.tsx:17-52` |
| D16 | BulkBar `رجّع` | button | يرجّع المحدد **من غير confirm**. disabled مع `Busy`. | `web/pages/deleted.tsx:170-175` |
| D17 | API الاسترجاع | API call | `POST /deleted/restore {Ids}` دفعات 200. يرجع `Results[{Id,Ok,Path?,Error?,Message?}]`. | `web/api.ts:225`، `src/dashboard/api.ts:344-348` |
| D18 | قواعد الاسترجاع | API call | نفس الـ path، version + 1، الكاتب يبقى الداشبورد، حدث `Restore`، نسخة جديدة، وإعادة بناء الـ index. `Conflict` لو فيه ملف شغال على المسار (ومنها محذوفين بنفس المسار: الأول ينجح والتاني يفشل). | `src/dashboard/repository.ts:307-334,365-372` |
| D19 | toast النتيجة | state | `الملف رجع لكل الاكونتات.` أو `<n> ملفات رجعت.`، وجزئي: `<ok> رجعوا، و<failed> لأ عشان فيه ملف شغال على نفس المسار.` (نفس السبب لأي فشل). | `web/pages/deleted.tsx:49-54` |
| D20 | بعد الاسترجاع / خطأ | state | يقفل الـ drawer لو المفتوح رجع، يفضي التحديد، reload، وعدادات الـ shell. error الطلب: `حصلت مشكلة. جرّب تاني.` | `web/pages/deleted.tsx:55-63` |
| D21 | فتح المعاينة | API call | ضغطة على الصف أو `Enter` → `GET /deleted/:id` يرجع نفس الحقول + `Content` و `LiveExists`. skeleton وقت التحميل، وأي error بيقفل الـ drawer من غير رسالة. | `web/pages/deleted.tsx:29-32,131-134,209-213`، `src/dashboard/api.ts:337-342`، `src/dashboard/repository.ts:293-305`، `web/api.ts:224` |
| D22 | drawer: header | state | `Title` + path chip + `v<n>` + وقت المسح النسبي. | `web/pages/deleted.tsx:181-190` |
| D23 | drawer: المحتوى | state | النص الخام في `pre` بـ `dir="auto"`، من غير render للـ Markdown ومن غير زرار نسخ. | `web/pages/deleted.tsx:204-207` |
| D24 | drawer: تعارض المسار | state | `فيه ملف شغال على نفس المسار، فالاسترجاع هيترفض. انقل أو امسح الشغال الأول.` والزرار disabled. | `web/pages/deleted.tsx:194,196` |
| D25 | drawer: `رجّع الملف` | button | primary، يسترجع ملف واحد من غير confirm. | `web/pages/deleted.tsx:196-199` |
| D26 | مفاتيح | shortcut | `j k ↑ ↓ x Space Ctrl+A Enter Esc`. `Esc` يقفل الـ drawer. متعطلة مع الـ drawer. مفيش مفتاح للاسترجاع. | `web/pages/deleted.tsx:66-81`، `web/table.tsx:54-93` |
| D27 | responsive الأعمدة | state | `الفولدر` بيختفي تحت 1000px، `اتمسح من` و **`هيتشال نهائي`** تحت 820، `اتمسح` تحت 420. | `web/app.css:358-375` |

## 5) صفحات السيرفر: login و device و message و logout

| # | العنصر | النوع | بيعمل إيه بالظبط | المصدر |
|---|---|---|---|---|
| L1 | صفحات السيرفر: الشكل العام | state | server-rendered من غير أي JS. `lang="ar" dir="rtl"`، title `<العنوان> · Shared Memory`، card فيها لوجو + `الذاكرة المشتركة` (link لـ `/dashboard`) + heading + note / error. | `src/dashboard/views.tsx:30-47,61-89` |
| L2 | CSS وfonts صفحات السيرفر | state | بتعتمد على `/dashboard/spa.css` المبني من `web/app.css` + `web/dark.css`، وهو والـ fonts من غير session. صفحة الموافقة OAuth (`/authorize`) بتستخدم نفس الملف. **شيل `web/` يكسرهم**. | `src/dashboard/bundle.ts:13-26`، `src/dashboard/routes.tsx:82-83,98-102`، `src/oauth/page.ts:36-44` |
| L3 | theme في صفحات السيرفر | state | بيمشي مع `prefers-color-scheme` بس. اختيار `sm-theme` المحفوظ مش بيتطبق. | `src/dashboard/bundle.ts:24`، `src/dashboard/views.tsx:30-47` |
| L4 | security headers | state | CSP صارم (`form-action 'self'`، من غير inline)، `X-Frame-Options DENY`، `no-store`، body أقصاه 64KB، و CSRF origin check على الـ forms. | `src/dashboard/routes.tsx:28-40,69-76` |
| L5 | login: الصفحة | nav | `GET /dashboard/login`. title `دخول`، heading `دخول الـ dashboard`، زرار `ادخل`. | `src/dashboard/views.tsx:91-113`، `src/dashboard/routes.tsx:104-109` |
| L6 | login: session شغالة | nav | تحويل 303 لـ `next` أو `/dashboard`. | `src/dashboard/routes.tsx:105-107` |
| L7 | login: notice الخروج | URL param | `?msg=loggedout` = `خرجت من الـ dashboard.` (`role=status`). أي قيمة تانية بتتجاهل. | `src/dashboard/views.tsx:7-15,74-78`، `src/dashboard/routes.tsx:108` |
| L8 | login: `next` | URL param | hidden field، بيتقبل لو طوله ≤300 وبيبدأ بـ `/dashboard/` ومش صفحة login، من غير `\` أو control chars. بيتحفظ مع رسائل الغلط. | `src/dashboard/routes.tsx:43-48,113`، `src/dashboard/views.tsx:95` |
| L9 | login: `الإيميل` | form field | `type=email`، required، ltr، `autocomplete=username`. السيرفر trim + lowercase + قص لـ 254. بيفضل مكتوب بعد الغلط. | `src/dashboard/views.tsx:96-99`، `src/dashboard/routes.tsx:29,112` |
| L10 | login: `الباسورد` | form field | required، `autocomplete=current-password`. بيتفضّى بعد الغلط. | `src/dashboard/views.tsx:100-103` |
| L11 | login: `كود الـ authenticator` | form field | required، `inputmode=numeric`، `pattern [0-9]{6}`، `maxlength 6`، `autocomplete=one-time-code`، ltr. السيرفر بيعمل trim. | `src/dashboard/views.tsx:104-107`، `src/dashboard/routes.tsx:118` |
| L12 | TOTP: قواعد السيرفر | API call | خطوة 30 ثانية بسماحية ±1. الكود **مش بيتستخدم مرتين** (حتى بين login و `/authorize`). مستخدم من غير TOTP secret مش بيدخل. | `src/oauth/totp.ts:59-68`، `src/oauth/repository.ts:81-106` |
| L13 | login: بيانات غلط | state | 401: `الإيميل أو الباسورد أو الكود غلط.` (رسالة واحدة لأي سبب، `role=alert`). | `src/dashboard/routes.tsx:119` |
| L14 | login: lockout | state | 429: `محاولات غلط كتير. استنى ربع ساعة وجرّب تاني.` بعد 5 محاولات غلط لنفس الإيميل، والمحاولة السادسة مرفوضة حتى بالبيانات الصح. 15 دقيقة من آخر محاولة اتحسبت، والنجاح بيصفّر العداد. | `src/dashboard/routes.tsx:115-117,121`، `src/auth/lockout.ts:1-26` |
| L15 | lockout: حدود | state | في الذاكرة (restart يصفّره)، مشترك مع `/authorize`، وأقصى 10000 إيميل متتبع (بعدها أي إيميل جديد بياخد نفس رسالة القفل). | `src/auth/lockout.ts:3,13-19`، `src/oauth/routes.ts:255-263` |
| L16 | login: rate limit على Nginx | state | حسب وثيقة النشر: `/dashboard/login` (GET و POST) 10 في الدقيقة لكل IP مع burst 10، والرد 429 من Nginx مش من الصفحة. | `../DEPLOY.md:207,226-229,257` |
| L17 | login: النجاح | nav | session جديدة + cookies `sm_dashboard` و `sm_consent` (4 ساعات، idle 30 دقيقة)، و 303 لـ `next` أو `/dashboard`. | `src/dashboard/routes.tsx:120-123`، `src/dashboard/session.ts:9-30,56-74` |
| L18 | صفحة محمية من غير session | nav | 303 لـ login، و `next` بيتحط للـ GET بس. cookie بايظة بتتمسح. | `src/dashboard/routes.tsx:128-137` |
| L19 | POST من غير CSRF صحيح | state | 403 صفحة `الطلب اترفض`: `الصفحة دي قديمة أو الطلب مش جاي منها. ارجع وجرّب تاني.` | `src/dashboard/routes.tsx:137-142` |
| L20 | device: بداية الطلب من الجهاز | API call | `POST /api/v1/kit/device {Label,Scopes?}` يرجع `DeviceCode`، `UserCode` (`XXXX-XXXX`)، `VerificationUri(Complete)`، `ExpiresIn 600`، `Interval 3`. `Label` 1 لـ 60، scope مش معروف = 400. | `src/kit/device-routes.ts:19-38`، `src/kit/device.ts:4-8` |
| L21 | device: حدود الطلبات | state | صلاحية 10 دقايق، أقصى 100 طلب مستني (429)، وفي الذاكرة (أي deploy يضيّعهم). | `src/kit/device.ts:4-6,41-59` |
| L22 | device: الصفحة محتاجة session | nav | `GET /dashboard/device?code=` ومن غير دخول يروح login ويرجع بنفس الكود. مفيش link ليها من الـ SPA. | `src/dashboard/routes.tsx:128-135,172` |
| L23 | device: إدخال الكود | form field | من غير `code`: heading `ربط جهاز بالكيت`، حقل `الكود اللي ظاهر على جهازك` (required، `maxlength 9`)، زرار `كمّل` (GET). | `src/dashboard/views.tsx:133,166-175`، `src/dashboard/routes.tsx:175` |
| L24 | device: تطبيع الكود | state | uppercase وتجاهل أي حاجة غير الحروف، 8 حروف من غير حروف العلة. | `src/kit/device.ts:7-8,34-39` |
| L25 | device: كود غلط أو منتهي | state | 404: `الكود ده مش موجود أو عدّى عليه 10 دقايق. شغّل أمر login تاني.` والحقل متعبي بأول 9 حروف من اللي اتكتب. | `src/dashboard/routes.tsx:176-179` |
| L26 | device: تفاصيل الطلب | state | `الجهاز <Label> بيطلب يتربط بحسابك بالكود <code>.` | `src/dashboard/views.tsx:134-138` |
| L27 | device: قائمة الصلاحيات | state | سطر لكل scope: `context:read`=`يقرا تفضيلاتك والدروس العامة في أول كل جلسة`، `lessons:write`=`يكتب دروس عامة تحت /lessons/general/`، `relay:write`=`يحفظ جلسات Claude Code على السيرفر (Relay)`، `relay:read`=`يفتح الجلسات المحفوظة ويرجّعها`، `kit:read`=`يقرا حالة مشاريعك وليالي الشغل وملخص التعلّم`، `kit:write`=`يكتب الـ profile والدروس وحالة المشاريع`. | `src/dashboard/views.tsx:116-123,139-143` |
| L28 | device: تحذير وتأكيد الكود | form field | `لو مش انت اللي كاتب أمر login دلوقتي، ارفض. للتأكيد، اكتب الكود اللي ظاهر في الـ terminal بتاعك.` حقل `الكود من الـ terminal` فاضي (required، `maxlength 9`، `XXXX-XXXX`، `autocomplete=off`). **الكود مش بيتملي لوحده** (anti-phishing). | `src/dashboard/views.tsx:144-152` |
| L29 | device: `وافق` | button | `POST /dashboard/device/approve {csrf,code,confirm}`. | `src/dashboard/views.tsx:145-156`، `src/dashboard/routes.tsx:183-188` |
| L30 | device: التأكيد مش مطابق | state | 400 نفس الصفحة: `الكود اللي كتبته مش هو الكود ده. اكتب الكود اللي ظاهر في الـ terminal بتاعك.` والطلب لسه مستني. | `src/dashboard/routes.tsx:189-191` |
| L31 | device: نجاح الموافقة | state | توكن كيت 365 يوم باسم الجهاز وصلاحياته، وصفحة `الجهاز اتربط`: `ارجع للـ terminal، الكيت هيكمّل لوحده. الجهاز ظاهر في الاكونتات وتقدر تلغيه من هناك.` | `src/dashboard/routes.tsx:192-198` |
| L32 | device: موافقة على طلب منتهي/مستخدم | state | 404 form إدخال الكود: `الكود ده مش موجود أو انتهى أو اتستخدم. شغّل أمر login تاني.` | `src/dashboard/routes.tsx:195-196` |
| L33 | device: `ارفض` | button | form لوحده من غير كتابة كود ومن غير confirm. صفحة `اترفض`: `الجهاز مش هياخد توكن. لو ماكنتش انت اللي طلبت، مفيش حاجة تعملها غير إنك تتجاهله.` (بتظهر حتى لو الكود مش موجود). | `src/dashboard/views.tsx:157-163`، `src/dashboard/routes.tsx:200-205` |
| L34 | device: الجهاز بيستلم | API call | `POST /api/v1/kit/device/token {DeviceCode}` = `Pending`/`SlowDown`/`Denied`/`Expired`/`Approved`. التوكن بيتسلّم مرة واحدة. | `src/kit/device-routes.ts:40-47`، `src/kit/device.ts:110-129` |
| L35 | message page | state | عنوان + رسالة + زرار `افتح الـ dashboard`. مستخدمة في: الطلب اترفض، الجهاز اتربط، اترفض. | `src/dashboard/views.tsx:181-190`، `src/dashboard/routes.tsx:141,197,204` |
| L36 | logout من الـ SPA | button | `POST /dashboard/api/logout` يلغي الـ session ويمسح الـ cookies ويرجع `{Ok:true}`، وبعده `/dashboard/login?msg=loggedout`. من غير confirm. (الزرار متجرد في S21 و S54.) | `web/api.ts:200`، `src/dashboard/api.ts:126-130`، `web/main.tsx:240-250` |
| L37 | logout بـ form | nav | `POST /dashboard/logout` (محتاج `csrf`) = 303 لـ `login?msg=loggedout`. مفيش صفحة بتعرض form ليه، بس الـ e2e بيفحصه. | `src/dashboard/routes.tsx:153-157`، `scripts/dashboard-e2e.ts:581-582` |

## حاجات شكلها مش مستخدمة أو ميتة

- `ملف اتشال نهائي` في Activity: `MemoryEvents` بتتمسح cascade مع الملف ومع الـ pending change، وكل حدث شفته ليه `MemoryId` أو `PendingChangeId`، فالـ `Path` المفروض عمره ما يبقى `null` (`web/pages/activity.tsx:152`، `src/db/schema.ts:205-206`، `src/dashboard/repository.ts:429`).
- `Change` في رد `GET /pending/:id` و `CurrentVersion` في صفوف Pending: راجعين ومحدش بيقراهم (`web/pages/pending.tsx:40-41`، `web/api.ts:216`).
- `Error` و `Message` في نتايج approve / reject / restore: السيرفر بيبعتهم والـ UI مش بيعرضهم (`web/pages/pending.tsx:12-17`، `web/pages/deleted.tsx:48-54`).
- `Label` و `Scopes` في رد `POST /tokens`: مش معروضين (`web/pages/accounts.tsx:35,80-104`).
- `POST /dashboard/logout` (الـ form): مفيش UI بيستخدمه. متجرب في الـ e2e، فالشيل قرار (`src/dashboard/routes.tsx:153-157`).
- `ListDeleted` بالـ pagination (50 و cursor): الـ API بينادي `ListAllDeleted` بس (`src/dashboard/repository.ts:274-291`، `src/dashboard/api.ts:335`). مذكور كمان في جرد D1.

## حاجات مش واضحة من الكود

- مفاتيح `a` / `r` من غير فحص typing أو modifiers: مقصودة ولا bug؟ السلوك من قراءة الكود، ومحتاج تأكيد بالتشغيل ومحتاج قرار قبل ما يتنقل (`web/pages/pending.tsx:89-98`).
- `وافق على الكل` / `ارفض الكل` على المفلتر بس ومن غير confirm: مقصود؟ الاسم بيقول "الكل".
- فتح `توكن جديد` تاني بعد نتيجة سابقة: ممكن التوكن القديم يظهر لحظة قبل ما الـ effect يصفّره (`web/pages/accounts.tsx:37-42`). محتاج render.
- اكونتين بنفس الـ `Label`: فلتر Activity بيدمجهم، وقائمة dialog الإلغاء بتستخدم الاسم كـ `key`. هل الأسماء المكررة بتحصل فعلا؟ السيرفر مش بيمنعها في إنشاء التوكن.
- ضغط سريع على `القراءات كمان` أثناء التحميل: مفيش حماية من رد قديم يوصل بعد الجديد. محتاج تجربة.
- هل الـ purge timer والـ `limit_req` متفعلين على السيرفر الفعلي: اللي في الـ repo ملفات نشر ووثيقة بس.
