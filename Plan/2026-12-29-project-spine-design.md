# تصميم: Project Spine

- **التاريخ:** 2026-12-29 · **مبني على:** `Plan/2026-12-29-project-lifecycle-gap.md` · **نسخة الكيت:** 0.9.0
- **قرارات المالك:** Spine كامل · النوعين (client و product) من أول نسخة · المستندات في `Plan/Project/` · "نفّذ P1 و P2 ورا بعض"
- **خطة التنفيذ:** `Plan/2026-12-29-project-spine-plan.md`
- **الحالة:** P1 و P2 و P3 و P4 اتنفّذوا. الملف ده بيوصف اللي اتبنى فعلاً، والفروق عن أول نسخة من التصميم في آخره.

## الفكرة في سطر

ملف حالة واحد لكل مشروع فيه 6 Gates بـ checkboxes، سكريبت بيتحقق منها، وسطر في الـ session brief بيقول إحنا فين. كل اللي بيتعمل جوه المرحلة بيستخدم الأدوار والـ playbooks الموجودة.

## 1. المراحل والـ Gates (واحد لواحد)

| # | المرحلة | الـ Gate | client | product |
|---|---|---|---|---|
| 1 | Discovery | **G1 Go / No-Go** | المشكلة بكلام العميل · صاحب القرار والميزانية · فحص الصفقة (Freelancer-Trap) · القرار: pursue · reshape · decline | مشكلة وعميل من دليل · نموذج دخل وسعر · تكلفة بمدى · stop rule · القرار |
| 2 | Scope | **G2 Scope** | بنود `SCOPE-01…` بـ acceptance · Out-of-scope · تقدير بمدى · **scope موقّع · عرض مقبول · deposit** | نفس البنود · موافقة المالك على الـ MVP · مقاييس نجاح بأرقام · **احتياجات الإطلاق (billing · legal · onboarding · قياس · support) بنود SCOPE أو "مش محتاجة"** |
| 3 | Blueprint | **G3 Technical** | Milestones ومخاطر · ADRs · بيئات · design و blueprint · long-lead items · **kickoff · ملكية الحسابات** | نفسه من غير بنود العميل |
| 4 | Build & QA | **G4 Release** | كل بند SCOPE مقفول في الخطط (محسوب بـ `coverage`) · critical journeys · authorization · security checklist · مفيش S1/S2 · **UAT موقّع** | نفسه · قبول المالك أو beta على staging |
| 5 | Release | **G5 Production** | نشر من tag متحقق منه · uptime check وتنبيهات · backup و restore متجرّب · README و RUNBOOK · مين بيرد على العطل | نفسه |
| 6 | Closure | **G6 Closure** | الحسابات باسم العميل · تدوير الـ credentials · تسليم الريبو · تدريب وضمان · مسح بيانات العميل · الفاتورة الأخيرة · **عرض retainer مكتوب** | billing بدفعة حقيقية · Terms و Privacy · onboarding من غير مساعدة · المقاييس بتتقاس · قناة support |

المرحلة الحالية = أول Gate لسه ما اتقفلش. مش بتتخزن لوحدها.

## 2. ملف الحالة `.agents/project.md`

Committed، وبنفس شكل الـ checkbox plan (نفس الـ regexes بتاعة `kit_plans`). الـ Gate بيتعرف من عنوانه مش من بنوده: Gate بنوده اتمسحت بيفضل مفتوح ومابيعدّيش.

```md
# Project: Acme CRM

- Type: client
- Level: standard
- Started: 2026-12-29

## G1 Go / No-Go — passed 2026-12-30
- [x] `Plan/Project/00-brief.md` written, no TBD left
- [x] A named decision maker and the budget range are known

## G2 Scope
- [ ] `Plan/Project/01-scope.md` written, no TBD left
- [ ] Scope signed by the decision maker (name and date in the document)
```

- عنوان الـ Gate بياخد: `passed <date>` · `waived <date>: <reason>` · `adopted <date>`.
- البند اللي بيبدأ بمسار مستند بيتحسب من الملف نفسه (موجود ومفيهوش `TBD` خارج code block مقفول)، مش من الـ checkbox. الـ code block اللي مش مقفول مابيخبّيش `TBD`.
- الملف بييجي مع الريبو، فمفيش حاجة منه بتوصل الـ session brief من غير فحص: `Type` و `Level` لازم يكونوا من القيم المعروفة، والباقي بيتقص.
- المشروع بيحتفظ بالبنود اللي بدأ بيها: `gates.json` بيتقرا عند `init` بس.
- **Level** مصدره الملف ده؛ `Playbooks/INDEX.md` بيقراه منه الأول و `.agents/memory/` fallback.

## 3. تعريف الـ Gates: مصدر واحد

`skills/kit-project/gates.json`: الـ Gates وبنودها (النص · الأنواع · المستويات) وجدول المستندات. `init` بيفلتر بالنوع والمستوى.

## 4. المستندات والقوالب

القوالب في `skills/kit-project/templates/` (جوه الـ skill عشان يشتغل لما يتنسخ لـ Codex و Kimi و Cline)، وبتتكتب في `Plan/Project/` بلغة المالك. المستند بيتنشئ وقت مرحلته.

| المستند | Gate | Minimum | Standard | Advanced | ملاحظة |
|---|---|---|---|---|---|
| `00-brief.md` | G1 | ✅ | ✅ | ✅ | قالبين: `.client` و `.product` |
| `01-scope.md` | G2 | ✅ | ✅ | ✅ | في Minimum معاه الأدوار ومين يشوف إيه |
| `02-requirements.md` | G2 | — | ✅ | ✅ | NFR · business rules · permission matrix · تفصيل كل بند |
| `03-plan.md` | G3 | ✅ | ✅ | ✅ | Milestones · مخاطر · بيئات · kickoff · سجل change requests |
| `04-design.md` | G3 | — | ✅ | ✅ | الشاشات · journeys · الـ 4 states · RTL |
| `05-blueprint.md` | G3 | — | ✅ | ✅ | معمارية · data model · API contracts · فهرس ADR · threat models |
| `06-qa.md` | G4 | — | ✅ | ✅ | journeys · coverage لكل SCOPE · security checklist · القبول |
| `07-release.md` | G4 | ✅ | ✅ | ✅ | خطة بتتكتب قبل النشر: مفيهاش أي خانة مابتتعرفش غير بعد النشر (دليل اللي حصل في G5). في Minimum معاها خطة التشغيل |
| `08-operations.md` | G5 | — | ✅ | ✅ | تنبيهات · backups · incidents · support · renewals |
| `09-handover.md` | G6 | — | ✅ | ✅ | client بس: سجل التسليم اللي العميل بيوقّعه |

- Minimum = 4 مستندات. Standard = 9 للـ product و 10 للـ client.
- الخانة الفاضية `TBD` ومعاها تلميح. ملاحظة القالب نفسها فيها `TBD`، فالمستند مابيعدّيش لحد ما تتشال.
- الأقسام متعلّمة في العنوان: `(Standard+)` · `(Advanced)` · `(Minimum only)` · `(client)` · `(product)`.
- القالب بياخد شكله من الـ playbook وبيشاور عليه بسطر `Rules:`، مابيكررش قواعده. سطور `Rules:` وملاحظة القالب للـ agent ومابتتكتبش في مستند المشروع.
- حاجة لسه مش معروفة والمالك وافق تتأجل: سطر `Open: <إيه · مين يحسمها · إمتى>` بدل `TBD`. الـ Gate بيعرض كل سطور `Open:` قبل الموافقة.

## 5. السكريبت `hooks/kit_project.py`

| الأمر | بيعمل إيه |
|---|---|
| `init --type client\|product --level … [--name …] [--phase N]` | يكتب ملف الحالة. `--phase N` لمشروع شغال: الـ Gates اللي قبله `adopted` |
| `status [--json]` | النوع · المستوى · المرحلة · بنود الـ Gate الحالي وحالة كل واحد |
| `check G<n>` | exit 1 مع قائمة الناقص: بند مفتوح · مستند مش مكتوب · `TBD` |
| `gate G<n> --approve` | يرفض لو `check` فشل أو Gate سابق مفتوح؛ يسجّل `passed <date>` |
| `gate G<n> --waive "<reason>"` | قرار المالك بسببه. بيظهر مختلف في `status` |
| `coverage [--json]` | كل عنوان `### SCOPE-NN` في `01-scope.md`: `done` (كل بنود الخطط اللي بتذكره متعلّمة) · `open` · `untracked` (مفيش بند خطة بيذكره)، وملفات الاختبار اللي بتذكره |
| `--remind` | PreToolUse hook: ملاحظة واحدة في الجلسة لو ملف كود اتكتب و G3 لسه مفتوح. مابيمنعش |
| `portfolio` | سطر المشروع لجدول كل المشاريع: الفولدر، النوع، المستوى، الـ Gate، العدّاد، التاريخ. مفيش نص من ملف الحالة بيدخله |
| `brief_line(root)` | بيستورده `project-brief.py` |

```text
- Project: client · standard · phase 2/6 Scope · G2 3/9 · next → <أول بند مفتوح>. `/sabry-kit:kit-project` runs the phase; a gate closes only with the owner's approval.
```

Switch: `"project_spine": false` أو `SABRY_KIT_PROJECT_SPINE=0`. من غير ملف حالة مفيش أي أثر.

### التتبّع (P3)

- **بند G4 المحسوب:** البند اللي بيبدأ بـ `` `coverage` of `Plan/Project/01-scope.md` `` مابيتعلّمش بالإيد. بيعدّي لما كل بند SCOPE يبقى مذكور في بنود خطط (`.agents/plans/*/plan.md`، في البند نفسه، أو في عنوان الـ phase بتاعه لما العنوان يسمّي بند واحد بس) وكلها متعلّمة. عنوان بيسمّي أكتر من بند مابيغطّيش حاجة: كان بيعدّي بند محدش بناه (اتكشف في تجربة الـ client الكاملة). الخطط الملغية مابتتحسبش، وخطة مش مقروءة (أكبر من 512KB أو تالفة) بتسيب البند مفتوح. الأرقام بتتقارن كأرقام (`SCOPE-1` = `SCOPE-01`)، وذكر رقم بند بره العناوين (مثلاً في Out of scope) مابيعملش بند مطلوب.
- **الاختبارات معلومة مش شرط:** `coverage` بيعرض ملفات الاختبار اللي فيها رقم البند (`git grep` على ملفات الاختبار)، بس الـ Gate بيتحسب من الخطط بس، عشان مش كل مشروع بيسمّي اختباراته بأرقام البنود.
- **بند اتبنى قبل ما المشروع يدخل الـ spine:** بند خطة واحد متعلّم ومعاه دليله.
- **اللي مستني في منتج مالوش رقم SCOPE**، فكل بند مرقّم داخل في الحساب.
- **Change requests:** `status` بيقرا جدول السجل في `03-plan.md` ويعرض كل طلب وحالته، و `status --json` بيدّي `next_change` (الرقم الجاي). الحالة لازم تكون من: `Proposed` · `Approved` · `Rejected` · `Deferred` · `Done`، وأي حاجة تانية بتظهر `?`.

### كل المشاريع ونسخة العميل (P4)

**جدول كل المشاريع.** ملف واحد في Shared Memory: `/owner/portfolio.md`، سطر لكل مشروع:

```text
- <slug> | <type> | <level> | <gate> <phase> | <done>/<total> | <date>
- al-example | client | standard | G4 Build & QA | 3/7 | 2026-12-29
```

| السؤال | القرار | السبب |
|---|---|---|
| ملف واحد ولا ملف لكل مشروع؟ | ملف واحد | الجدول بيتقرا بـ `memory_read` واحد. `/projects/` فيها مئات الملفات، والمرور عليها صفحات |
| مين بيكتب؟ | الـ skill، بأدوات Shared Memory اللي في الجلسة (`memory_read` ثم `memory_write` برقم النسخة) | token الـ hooks صلاحيته `lessons:write` بس، والسيرفر مشروع تاني |
| إمتى؟ | بعد `init`، بعد كل قرار `gate`، ومع عرض الجدول | دي اللحظات اللي الحالة بتتغيّر فيها |
| السطر بيتكوّن منين؟ | `kit_project.py portfolio` | صيغة واحدة ثابتة، والاستبدال بأول خانة (`- <slug> |`) |
| الـ slug منين؟ | اسم الريبو من الـ git remote (`owner-repo`)، ولو مفيش remote يبقى اسم الفولدر | نفس السطر من أي جهاز أو جلسة سحابية، وفولدرين بنفس الاسم لعميلين مايكتبوش فوق بعض. فولدر اسمه فيه حروف مش ASCII بياخد 4 خانات hash |
| إيه اللي مايتكتبش؟ | الأسعار، التواريخ التعاقدية، نص البنود، محتوى المستندات، وأي نص من ملف الحالة | الملف بيتشاف من كل الحسابات. اسم الريبو أو الفولدر بيتكتب، فلو فيه اسم العميل هيظهر |
| مفيش أدوات Shared Memory؟ | الـ skill بيقول مرة واحدة إن الجدول ما اتحدّثش وبيكمّل | الـ Gate مايتعطّلش على حاجة اختيارية |

الجدول بيتعرض مرتّب بالأقدم أولاً، والمشروع اللي سطره أقدم من 14 يوم بيتعلّم: ده اللي محتاج نظرة.

**نسخة العميل PDF.** `skills/kit-project/render.py <مستند.md> [--section "<عنوان>"] [--skip "<عنوان>"] [--sign "<عنوان>"] [--identity KEY] [--out DIR] [--html-only]`. القرار في `Plan/ADR/0001-client-pdf-from-markdown.md`.

- بيرفض أي مستند فيه `TBD` وبيطبع السطور، زي ما الـ Gate بيعمل. سطور `Open:` بتعدّي لأنها قرار من المالك.
- `--section` بيطلّع العنوان الرئيسي والأقسام المختارة بس: قبول الـ UAT قسم واحد من `06-qa.md`، والباقي داخلي. `--skip` بيشيل قسم هو سجل داخلي (سجل العرض والـ deposit في الـ scope).
- `--sign` لنسخة التوقيع: خانات `TBD` في القسم ده بس بتطلع سطر فاضي يتملي بالإيد. المستند نفسه بيفضل فيه `TBD` لحد ما العميل يوقّع والاسم والتاريخ يتكتبوا، فالـ Gate مايتقفلش قبلها.
- الملف بيطلع في `Plan/Project/pdf/`. أي ملف قديم بنفس الاسم بيتمسح قبل الطباعة، فلو الطباعة فشلت مفيش نسخة قديمة تتحسب جديدة.
- كل النص بيتعمله escape. اتجاه كل فقرة وخانة بيتحدد لوحده (`dir="auto"`)، فالعربي والإنجليزي في نفس المستند بيطلعوا صح.
- الهوية (الاسم في رأس الصفحة) من هويات الـ quote في `~/.agents/quote/`. مفيش هوية → المستند بيطلع بعنوانه بس.
- الـ skill بيدّي المالك مسار الملف. الإرسال للعميل بيعمله المالك.
- **لغة العناوين (قرار المالك 2026-12-29):** `next` بيكتب العناوين والتسميات بلغة المالك، واللي الكيت بيقراه بالاسم بيفضل زي ما هو: `SCOPE-NN` · `CR-NN` وكلمة حالته · `TBD` · `Open:` · `N/A:` · `No build:`. القسم اللي بيفضل في المستند بيتشال منه tag النوع أو المستوى.

## 6. الـ skill `/sabry-kit:kit-project`

| الأمر | بيعمل إيه |
|---|---|
| `init` | النوع والمستوى (سؤال لو مش واضح)، ومشروع شغال بيقترح مرحلته من الريبو ويسأل. الـ Gates اللي `adopted` مابتتكتبلهاش مستندات، والموجود (scope موقّع · عرض مقبول) بيتلخّص ويتشاور عليه |
| `status` | جدول الـ Gates وبنود الـ Gate الحالي والخطوة الجاية |
| `next` | يقرا قسم المرحلة الحالية بس من `references/phases.md`، يكتب مستنداتها من القوالب، ويشغّل أدوارها. مابيخترعش سعر ولا تاريخ ولا توقيع. البند بيتعلّم ودليله مكتوب في نفس السطر بعد ` — `. اللي في الريبو بيتأكد منه من الريبو، واللي بره الريبو بكلمة المالك |
| `gate` | `check` → جدول الأدلة وسطور `Open:` والـ change requests اللي لسه `Proposed` → موافقة المالك بـ `AskUserQuestion` → `--approve` أو `--waive` |
| `change` | change request حسب `practices/change-requests.md` في سجل `03-plan.md`، برقم `next_change` من `status --json` |
| `portfolio` | يقرا `/owner/portfolio.md` من Shared Memory، يحدّث سطر المشروع الحالي، ويعرض الجدول بالأقدم أولاً |
| `pdf` | نسخة العميل من مستند أو قسم منه بـ `render.py`. الـ skill بيدّي المسار والمالك هو اللي بيبعت |

## 7. اللي اتغيّر في الموجود

| الملف | التغيير |
|---|---|
| `hooks/project-brief.py` | سطر `Project:` بعد سطر الـ plan |
| `hooks/hooks.json` · `verify-hooks.py` · `hooks/README.md` | تسجيل `kit_project.py --remind` على `Write\|Edit\|MultiEdit` واختباراته في الـ verifier |
| `hooks/kit_config.py` · `kit_profile.py` · `kit_update.py` | switch `project_spine` ووصفه وملاحظة التحديث |
| `rules/knowledge-and-plans.md` | بند واحد (332 حرف) بيتحقن كل جلسة |
| `Playbooks/INDEX.md` · `practices/project-kickoff.md` | Level و kickoff note يشاوروا على الـ spine |
| `Playbooks/practices/requirements-scoping.md` | تصليح: فحص `الخ` كان بيمسك كلمة «الخصوصية» |
| `skills/kit-orchestrate/SKILL.md` | الـ handoff يذكر المرحلة وبنود SCOPE |
| `README.md` · `README.en.md` · `CHANGELOG.md` · الـ manifests · adapters | skill جديد ونسخة 0.9.0 |
| `hooks/verify-hooks.py` | suite جديد: `test_project_pdf.py` |
| `Plan/ADR/` | أول ADR للكيت نفسه: اختيار الـ renderer (`Decisions/` متجاهَل في ريبو الكيت) |
| `hooks/kit_plans.py` | قاعدة واحدة للـ code blocks (`open_lines`) بيستخدمها الـ spine والخطط: block مش مقفول مابيخبّيش اللي بعده |

## 8. الفروق عن أول نسخة من التصميم

| كان | بقى | السبب |
|---|---|---|
| أرقام المتطلبات `R1` | `SCOPE-01` | عرف 3 playbooks موجودة (`requirements-scoping` · `definition-of-done` · `change-requests`) |
| التوقيع والـ deposit في G1 | في G2 | التسعير بييجي بعد scope مكتوب (`estimation.md`)؛ G1 بقى تأهيل الصفقة |
| الـ kickoff في G1 | في G3 | الـ kickoff بعد التوقيع والـ deposit |
| `07-release.md` في G5 | في G4 | خطة النشر والـ rollback تتكتب قبل النشر |
| 9 مستندات | 10 | `09-handover.md` للـ client: مستند بيتوقّع، مش checkboxes |
| القوالب في `Templates/project/` | جوه الـ skill | الـ skill يشتغل لما يتنسخ لأدوات تانية |
| `init` ينشئ `Plan/Project/` | بيتنشئ مع أول مستند | git مابيحفظش مجلد فاضي |

## 9. التجارب والمراجعة

| الجولة | النتيجة | اللي اتصلّح بعدها |
|---|---|---|
| تجربة 1: product · Minimum | وقفت عند G1 بـ 42 `TBD` | القوالب تقيلة على Minimum · `07-release.md` كان بيطلب حاجات مابتتعرفش غير بعد النشر · احتياجات الإطلاق مالهاش بنود SCOPE · السعر مش متعلّم للـ client |
| تجربة 1: client · Standard | G1 عدّى، G2 وقف 5/9 بـ 12 `TBD` (نواقص حقيقية في الـ scope الموقّع) | مسار للـ scope الموقّع والسعر المتفق عليه · سطور `Rules:` ماتتكتبش في مستند العميل · تفصيل البند مايكررش `01-scope.md` · فحص التواريخ بالتقويم · تصليح grep في `requirements-scoping.md` |
| تجربة 2: product · Minimum (agent جديد، نفس الحقايق مكمّلة) | **الـ 6 Gates عدّوا، 0 `TBD`**، 4 مستندات من 47 لـ 107 سطر | تنبيهات G5 حسب المستوى · threat model في Minimum سطر مخاطر · "محتاج ومفيش build" في احتياجات الإطلاق · سطر `Date check` في الخطة · long-lead items للنوعين · معايير القبول تتعرض قبل تسجيل الموافقة |
| `code-reviewer` على P4 | blocker واحد + 6 إصلاحات | نسخة التوقيع ماكانتش بتطلع لأن خانات التوقيع `TBD` (اتحلّت بـ `--sign`) · PDF قديم كان بيتحسب نجاح · regex العناوين بيعلّق على سطر طويل وبيمسح `#` من `C#` · `الـTBD` و `__TBD__` كانوا بيعدّوا · فولدرين بنفس الـ slug بيكتبوا فوق بعض · symlink في مكان الملف |
| تجربة الـ skill (P4) | 5 مهام مشيوا صح، 8 نقط غموض | agent مشّى `pdf` و `portfolio` من النص بس: رفض مع `TBD`، سأل قبل مستند داخلي، ودمج السطر صح. النقط اتصلّحت في النص (الهوية الواحدة، مكان الملف، المشاريع المقفولة، مستند غير القائمة) |
| `code-reviewer` على P3 | 2 blockers + 8 إصلاحات | خطة فيها code block مش مقفول أو أكبر من 512KB كانت بتطلّع بند `done` غلط · رقم بند من 5000 خانة كان بيوقّع الـ brief · `git grep` مع إعدادات المستخدم · صفوف CR من غير `\|` في الآخر · `SCOPE-1` مقابل `SCOPE-01` · الملاحظة من غير session id · 4 اختبارات جديدة (35) |
| `code-reviewer` بسياق نضيف | blocker واحد + 3 إصلاحات | `Type` و `Level` بيتفحصوا قبل الـ brief · `TBD` في code block مش مقفول بيتحسب · الـ Gate من العنوان · ملف حالة فيه bytes غلط مابيكسرش `gate` · 8 اختبارات جديدة (27) |

**اللي لسه متجرّبش:** الكتابة الفعلية في Shared Memory (`/owner/portfolio.md` لسه مش موجود؛ الدمج اتجرّب dry run بس) · الـ PDF على Windows · الـ hook التنبيهي جوه جلسة حقيقية (اتجرّب بنفس الـ payload بس) · `coverage` على ريبو كبير · الـ skill بعد تعديلات P3 · client من G3 لـ G6 (التجربة وقفت عند G2 بنواقص حقيقية) · مستويات Standard و Advanced للـ product · مشروع حقيقي بأسئلة للمالك (الـ agent في التجربة كان معاه ورقة حقايق جاهزة) · آخر تعديلات القوالب بعد التجربة 2.

## 10. اللي اتساب بقصد

- نوع ثالث `internal`: محدش طلبه. يتضاف كسطور في `gates.json`.
- مزامنة GitHub Issues و Milestones.
- منع الكتابة قبل الـ Gate: ملاحظة واحدة في الجلسة مش منع. القرار للمالك.
- توقيع أو قفل للموافقات: الموافقة سطر بتاريخ في ملف committed، والـ git history هو السجل.

## 11. الباقي

الأربع مراحل اتنفّذوا. اللي فاضل تجربة على مشروع حقيقي: القسم 9.
