# خطة S2 + K2: الـ relay

> الحالة: **الجدول اتعرض والقرارات اتاخدت (قسم 9). التنفيذ مستني دمج S1 (#8 لـ #11).** مفيش كود اتكتب.
> المرجع: `Plan/2026-12-29-night-run-and-project-hub-design.md` قسم 5.5 (R1 لـ R15).
> اتراجعت على الكود النهارده: السيرفر `feat/kit-hub-digest` (`0ace650`) والكيت `7e9b3dc`.

## 1. الهدف

1. تشوف كل جلسة relay مخزّنة فيها إيه: اسمها، ملفاتها، نقط الحفظ، واللي اتستبعد وليه.
2. تقرا المحادثة والتغييرات من claude.ai والموبايل من غير git ولا shell.
3. الاستعادة تشتغل من أول مرة، ولما تفشل تقول السبب.
4. مفيش secret يطلع في snapshot، والجلسات القديمة تتمسح.

## 2. الوضع الحالي (متأكد منه من الكود)

الـ 15 مشكلة كلهم لسه موجودين بعد S1 و K1.

| # | الدليل |
|---|---|
| R1 | `web/pages/relay.tsx`: الـ drawer فيه عدّادات وأمر استعادة بس |
| R2 | `RelaySessions`: `SessionKey` · `Repo` · `Branch` · `Surface`، ومفيش اسم ولا ملخص |
| R3 | `relay.py capture_snapshot`: git bundle، ومفيش قايمة ملفات بتتبعت |
| R4 | `relay.py cmd_status`: عدّادات وآخر خطأ بس |
| R5 | `resume.ts`: آخر 16,000 حرف، والـ tool call بيتكتب `[tool: Edit]` من غير مسار |
| R6 | `mcp/server.ts RestoreSteps`: مسار الكيت متخمّن بـ `ls -d`، و `rebuild` بيرفض أي checkout مش نضيف، ومفيش `git fetch` قبل الـ bundle |
| R7 | نفس السطر آخره `; rm -f "$F"` فالـ exit code دايماً صفر |
| R8 | `relay.tsx`: `--clone github.com/owner/repo` من غير `https://`، و git بيقراه مسار محلي |
| R9 | `export.ts`: `Map` في الذاكرة، ومكتوب عليه `shortcut:` |
| R10 | `claims.ts SessionTokenScopes`: مفيش `relay:read`، فجلسة cloud ماتقدرش تقرا حتى جلستها |
| R11 | `BuildResume` بيقف عند أول blob متشفّر بـ age، والخطوات من غير `--identity` |
| R12 | docstring `relay.py`: «snapshot files are not scanned, they are kept out by name» |
| R13 | `repository.ts ConnectionIsLive`: بيبص في `AccessTokens` بس، وتوكنز الـ claim في `RelayClaims` |
| R14 | مفيش route للحذف، و `PurgeOldBlobsBatch` بيمسح `Transcript` و `Artifact` بس |
| R15 | bundle فوق 12 MB: `ValueError` ومفيش حاجة بتتبعت |

## 3. الشرايح وجدول النطاق

4 شرايح. كل شريحة = PR في `Khaymah/shared-memory` + commit على branch الكيت + مراجعة مستقلة.
PRs السيرفر بتتفتح على `main` بعد دمج S1 (قرار المالك)، عشان ترقيم الـ migrations (آخر واحد `0014`).

### A. شوف المخزّن (R2 · R3 · R4 · R12)

| المطلوب | الريبو | اللي بيتغيّر | اللي مابيتغيّرش |
|---|---|---|---|
| R2 اسم وملخص ومشروع | سيرفر | migration `0015`: `RelaySessions` + `Title` · `Summary` · `CloneUrl` · `ProjectSlug` · `SnapshotNote` (كلهم nullable). `POST /relay/sessions` بيقبلهم اختياري، وبيرجّع `Accepts: ["Files","Patch"]` | شكل الطلب القديم. كيت قديم بيشتغل زي ما هو |
| | كيت | `relay.py register`: `Title` = أول طلب في الجلسة، `Summary` = آخر رد. الاتنين بيتفحصوا كاملين قبل القص (درس K1c). `ProjectSlug` بنفس حساب `kit_project` | مفتاح الجلسة، الـ claim، الـ outbox |
| R3 قايمة الملفات | سيرفر | جدول `RelayFiles` (جلسة · snapshot · مسار · A/M/D/R · حجم · سطور زايدة وناقصة · سبب الاستبعاد). `PUT /relay/sessions/:key/snapshots/:seq/files` (JSON، لحد 2,000 ملف و 512 KB). `GET /relay/sessions/:key/files` | تخزين الـ blobs والتشفير والـ quota |
| | كيت | بعد كل snapshot: manifest من `git diff --name-status --numstat` ضد آخر commit مرفوع، بند جديد في الـ outbox | الـ bundle نفسه |
| R12 فحص الـ snapshot | كيت | السطور الجديدة في كل ملف متغيّر بتعدّي على `scan-secrets`. الملف المصاب بيفضل على نسخة آخر commit (مابيتمسحش عند الاستعادة) وبيتكتب في الـ manifest. secret في commit مش مرفوع: مفيش bundle، والسبب في `SnapshotNote` | الاستبعاد بالاسم (`.env` · المفاتيح · `.relayignore`) |
| R4 `relay.py list` | كيت | أمر جديد: جلسات الجهاز، اللي اتبعت، اللي مستني، اللي اتستبعد وليه. مع توكن بيقرا: نسخة السيرفر كمان | `status` |
| أدوات الكونكتور | سيرفر | `relay_sessions` بيرجّع الاسم والملخص والمشروع وعدد الملفات. أداة جديدة `relay_files` | `relay_claim` · أدوات `memory_*` |

### B. اقرا من غير git (R5 · R1 كـ API · R15)

| المطلوب | الريبو | اللي بيتغيّر | اللي مابيتغيّرش |
|---|---|---|---|
| R5 patch نصي | سيرفر | migration `0016`: نوع blob رابع `Patch` (نفس مسار `PUT …/blobs/:kind/:seq`: checksum · vault · quota). `GET /relay/sessions/:key/patch?path=` بيرجّع diff ملف واحد. أداة `relay_file` | الـ bundle بيفضل مصدر الاستعادة الكاملة |
| | كيت | diff نصي ضد آخر commit مرفوع من الشجرة اللي عدّت الفحص، لحد 2 MB. الملف الـ binary أو الكبير بيتكتب في الـ manifest «من غير patch» | — |
| R1 المحادثة بالصفحات | سيرفر | `GET /relay/sessions/:key/transcript?before=&limit=` (لحد 50 رسالة و 64 KB). الـ tool call بمساره أو أمره. أداة `relay_transcript` | `relay_resume` بيفضل يرجّع آخر 16,000 حرف |
| R15 bundle فوق 12 MB | كيت | الـ manifest والـ patch بيتبعتوا برضه، و `SnapshotNote = "skipped: size"` | الحد 12 MB |

### C. استعادة سليمة (R6 لـ R11)

| المطلوب | الريبو | اللي بيتغيّر | اللي مابيتغيّرش |
|---|---|---|---|
| R6 | كيت | `import` و `restore`: `git fetch` الأول. checkout مش نضيف: worktree جديد جنبه بدل الرفض. commit ناقص: رسالة باسمه | `--into` و `--worktree` و `--clone` |
| R6 من غير الكيت | سيرفر | `POST /relay/export` بيقبل `Format: "patch"`. `relay_resume` بيرجّع طريقتين: كاملة بالكيت، و `git apply` بـ curl و git بس | صيغة الـ tar |
| R7 | سيرفر | الخطوات: `trap` للتنظيف و exit code حقيقي، ورسالة واضحة لو الكيت مش موجود | — |
| R8 | سيرفر + كيت | الكيت بيبعت `CloneUrl` كامل (من غير user ولا password). أمر الـ dashboard بيستخدمه | `Repo` المختصر بيفضل للبحث |
| R9 | سيرفر | migration `0017`: جدول `RelayExportLinks` (hash التوكن · جلسة · انتهاء · عدد الاستخدام). `ops-purge` بيمسح المنتهي | 15 دقيقة و 3 استخدامات |
| R10 | سيرفر | توكن الـ claim بيقرا **جلسته بس** (`GET …/sessions/:key` وملفاتها) | مايقدرش يعدّ الجلسات ولا يقرا غيرها |
| R11 | سيرفر | جلسة age: `Encrypted: true` والخطوات فيها `--identity` | السيرفر مابيقراش age |

### D. الملكية والعمر (R13 · R14)

| المطلوب | الريبو | اللي بيتغيّر | اللي مابيتغيّرش |
|---|---|---|---|
| R13 | سيرفر | `ConnectionIsLive` بيحسب توكن claim لسه شغّال لنفس الجلسة | قاعدة «كاتب واحد للجلسة» |
| R14 حذف | سيرفر | `DELETE /relay/sessions/:key` (توكن جهاز بـ `relay:write`. توكن الـ claim لأ). بيمسح الصفوف وملفات الـ blobs | مفيش أداة حذف في الكونكتور |
| | كيت | `relay.py delete KEY` | `forget` (محلي بس) |
| R14 مدة الحفظ | — | **مش هتتبني (قرار المالك):** مفيش مسح تلقائي للجلسات، الحذف بإيدك بس | مسح الـ transcript بعد 180 يوم زي ما هو، والـ snapshots بتفضل |

## 4. قرارات جوه الخطة

| القرار | السبب | اللي بنتنازل عنه |
|---|---|---|
| الـ patch نوع blob رابع، مش جدول نصوص | بيعدّي على نفس الـ checksum والـ vault والـ quota والـ idempotency | migration بيوسّع الـ check constraint |
| الـ manifest في جدول `RelayFiles` | الـ dashboard والأدوات محتاجين يستعلموا بالمسار من غير فك تشفير | مسارات الملفات plain في الـ DB (مش محتواها) |
| وضع age: لا اسم ولا manifest ولا patch بيتبعت | وعد age إن السيرفر مايقراش حاجة | جلسة age بتظهر «مشفّرة عندك» بس |
| الملف المصاب بيفضل على نسخة آخر commit | لو اتشال من الشجرة، الاستعادة هتمسحه | تغييرات الجلسة على الملف ده مابتترفعش |
| `allow-secret` مابيعفيش ملف من الفحص | الملف جاي مع الريبو (نفس قرار K1c) | false positive ممكن يستبعد ملف، وبيبان في `list` |
| مفيش مسح تلقائي للجلسات (قرار المالك) | مفيش جلسة تختفي من غير ما تعرف | المساحة بتزيد لحد ما تحذف بإيدك (`relay.py delete`)، والـ quota هو الحد |
| الكيت بيعرف قدرات السيرفر من `Accepts` | سيرفر قديم بيرد 404 على route جديد، والكيت بيفهم 404 «الجلسة مش موجودة» فالطابور يقف | — |

ADR واحد في ريبو السيرفر مع الشريحة A: `Plan/ADR/0002-relay-readable-patch.md`.

## 5. النشر (DevOps-SRE)

| السؤال | الإجابة |
|---|---|
| Rollback | الـ migrations إضافة بس (أعمدة nullable · جدولين · توسيع constraint). الرجوع بالكود آمن والأعمدة بتفضل. الكيت: النسخة اللي قبلها أو `"relay": false` |
| كيت جديد + سيرفر قديم | مفيش `Accepts`، فمفيش manifest ولا patch بيتبنوا. الحقول الجديدة بتتجاهل |
| كيت قديم + سيرفر جديد | نفس السلوك الحالي |
| الرصد | `relay.py status` و `list`، و `scripts/relay-e2e.ts` هيتوسّع |
| قبل أول deploy | `ops-backup` (مطلوب أصلاً لـ S1) |
| الترتيب | #8 ← #11 يتدمجوا الأول (merge commit، مش squash)، وبعدهم PRs الـ S2 على `main` بالترتيب |

## 6. الأمان

- **سطح جديد:** الـ patch وصفحات المحادثة بيوصلوا لأي محادثة claude.ai على اتصال `ReadWrite` أو `Review`. اتصال read-only مرفوض زي النهارده.
- **Prompt injection:** كل رد من `relay_file` و `relay_transcript` متعلّم إنه بيانات من ريبو وجلسة قديمة، مش تعليمات.
- **المسار:** `path` بيتطابق بالنص مع صف في `RelayFiles` لنفس المستخدم والجلسة. مفيش مسار على الـ disk بيتبني من المدخل.
- **الأسرار:** الفحص قبل أي حاجة تطلع (R12)، والـ patch بيتبني من الشجرة اللي عدّت الفحص. `Title` و `Summary` بيتفحصوا كاملين قبل القص.
- **الحذف:** توكن جهاز أو جلسة dashboard. توكن الـ claim مايقدرش.
- **لينكات التحميل:** hash بس في الجدول، زي ما هي في الذاكرة دلوقتي.
- كل query جديد بيفلتر بـ `UserId`.

## 7. اللي مش في الخطة بقصد

- صفحات الـ dashboard (R1 كواجهة): مع إعادة التصميم. الـ API جاهز لها.
- ملخص بالـ LLM: `Summary` هو آخر رد مقصوص.
- حذف من الكونكتور، ومسح تلقائي للجلسات القديمة (قرار المالك).

## 8. التحقق لكل شريحة

1. اختبارات السيرفر (`bun test`) + typecheck، واختبارات الكيت (`pytest hooks`) + `verify-hooks` + `build_adapters --check`.
2. تشغيل حقيقي: كيت ضد سيرفر محلي بـ Postgres (جلسة · snapshot · manifest · patch · استعادة · حذف).
3. مراجعة مستقلة بـ context نضيف، وإصلاح اللي يطلع.

مش هيتجرّب: claude.ai الحقيقي (حدود عدد الأدوات وحجم الرد)، Windows، وبياناتك على السيرفر الحقيقي.

## 9. قرارات اتاخدت (2026-12-29)

| القرار | اختيار المالك |
|---|---|
| إمتى التنفيذ | بعد دمج S1 (#8 لـ #11). مفيش كود قبل كده |
| الواجهة | تستنى التصميم الجديد. الـ API بس دلوقتي |
| مدة حفظ الجلسات | من غير مسح تلقائي |
| بعد الدمج | الأربع شرايح ورا بعض تلقائي: PR لكل شريحة على `main` ومراجعة مستقلة بعد كل واحدة |
