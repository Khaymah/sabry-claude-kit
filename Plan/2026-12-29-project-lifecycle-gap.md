# تشخيص: ليه الكيت مش بتدير مشروع من أوله لآخره

- **التاريخ:** 2026-12-29 · **النسخة وقت التشخيص:** 0.6.8 (واتراجع على 0.8.0: التحديث كله في `ops-dashboard-ui` ومابيغيّرش التشخيص)
- **المرجع:** محادثة ChatGPT عن أقل متطلبات مشروع برمجي من الصفر للـ deployment (8 مراحل · 40 deliverable · 5 Gates · مجلد تأسيسي لكل مشروع).
- **الحالة:** التشخيص اتقبل والقرارات الثلاثة اتاخدت (آخر الملف). التصميم في `Plan/2026-12-29-project-spine-design.md` والخطة في `Plan/2026-12-29-project-spine-plan.md`.

## الخلاصة

المعرفة اللي في المحادثة موجودة في الكيت تقريباً كلها. اللي ناقص هو **العمود الفقري**: مفيش حاجة بتقول "المشروع ده في أنهي مرحلة، إيه اللي اتسلّم، وإيه اللي لازم يخلص قبل ما نعدّي للي بعده".

الكيت بتشتغل على مستوى **المهمة** (feature · bugfix · release)، والشركات بتشتغل على مستوى **المشروع**.

## المقارنة: المحادثة مقابل الكيت

المطابقة اتعملت من أسماء الملفات والـ INDEX بتاع كل مجلد، مش من قراية كل playbook كامل.

| # | المجال | موجود في الكيت (معرفة وأدوار) | الناقص |
|---|---|---|---|
| 1 | Business | `market-researcher` · `business-analyst` · `growth-strategist` · `business-developer` · playbook `idea` في `kit-orchestrate` · قاعدة Freelancer-Trap · `quote` | Business Brief بقالب ومكان ثابت · قرار Go / No-Go متسجّل |
| 2 | Product | `senior-pm` (PRD · Build/Defer/Kill) | وثيقة Scope + MVP + Out-of-scope في مكان ثابت · Roadmap |
| 3 | Requirements | `practices/requirements-scoping.md` · `business-analyst` | أرقام متطلبات على مستوى المشروع بتتربط بالمهام والاختبارات · Permission Matrix · NFR checklist |
| 4 | Project Management | `delivery-manager` · `estimation.md` · `change-requests.md` · `project-kickoff.md` · `kit_plans.py` | Backlog و Milestones للمشروع كله (الـ plans الحالية لكل مهمة لوحدها) · Risk Register عايش · حالة المشروع في مكان واحد |
| 5 | Design | `ui-ux` · `color-palette` · `ops-dashboard-ui` · `aurora-dark-ui` · الـ 4 states في الـ DoD | Sitemap + User Flows + Screen spec كـ deliverable قبل الكود |
| 6 | Architecture | skill `architecture-decision` + `Quality-Gate.md` · `Playbooks/architecture` · `contract-first.md` · `security/threat-modelling.md` · `Stacks/` | Technical Blueprint واحد للمشروع (Overview + ERD + API contracts) · موافقة تقنية قبل البناء |
| 7 | Engineering | الأقوى: hooks (comments · commit style · secrets · code traps) · `git-workflow.md` · قالب eslint · backend-kit | شبه مفيش (checklist تجهيز الريبو: README · `.env.example`) |
| 8 | QA & Security | `qa-tester` · `code-reviewer` · `security-reviewer` · `team-review` · `project-audit` · `prelaunch-security-checklist.md` | Test Plan للـ critical journeys مربوط بالمتطلبات · سجل UAT sign-off |
| 9 | Deployment | `devops-sre` · 40+ playbook في `Playbooks/devops` · `release-rollback.md` · playbook `release` | سجل Release لكل مشروع (خطة rollback مكتوبة · قرار go-live) |
| 10 | Operations | `monitoring-logs` · `backups-restore` · `incident-postmortem` · `solo-on-call` · `maintenance-contracts-sla` · `client-handover` · `support-triage` | Runbook للمشروع · سجل التسليم · حالة ما بعد الإطلاق (ضمان · retainer) |

## السبب الجذري (6 فجوات)

| # | الفجوة | الدليل في الريبو |
|---|---|---|
| 1 | **مستوى المهمة مش المشروع** | `kit-orchestrate` فيه 7 playbooks منفصلة (`feature` · `bugfix` · `idea` · `release` · `integration` · `support` · `offer`). `idea` بتقف عند الـ CTO، ومفيش حاجة بتوصلها بـ `offer` ثم kickoff ثم البناء ثم `release` |
| 2 | **المعرفة pull مش push** | الـ playbook بيتقرا لما نص الطلب يطابقه (`playbook-route.py`). مفيش حاجة بتقول "إنت في المرحلة X وناقصك Y" |
| 3 | **مفيش قوالب مخرجات** | `Templates/` فيه eslint بس. `project-kickoff.md` بيقول اكتب `Plan/kickoff.md` ومفيش قالب ولا حاجة بتتأكد إنه موجود |
| 4 | **مفيش حالة للمشروع** | `project-brief.py` بيعرض الريبو والـ branch وآخر commit والـ plan النشطة. مفيش مرحلة ولا Gate |
| 5 | **مفيش Gates على المراحل** | `Quality-Gate.md` للقرارات المعمارية، والـ DoD للمهمة. مفيش بوابة بتمنع الانتقال من مرحلة لمرحلة |
| 6 | **مفيش نظرة على كل المشاريع** | 10+ مشروع، وكل واحد حالته في ريبو لوحده. مفيش جدول واحد |

## الاتجاه المقترح: Project Spine

طبقة رفيعة فوق الموجود. مفيش playbook هيتكتب من جديد؛ الطبقة دي بترتّب الموجود وتحاسب عليه.

### A. حالة المشروع
ملف واحد صغير `.agents/project.md` (committed): النوع (client · own product · internal) · المستوى (Minimum · Standard · Advanced، نفس مستويات الـ playbooks) · المرحلة الحالية · حالة كل Gate بالتاريخ والدليل · فهرس المخرجات ومساراتها.

سكريبت `hooks/kit_project.py` (`init` · `status` · `gate` · `next`) على نفس نمط `kit_plans.py`، وسطر واحد في الـ session brief:

```text
- Project: client · Standard · Phase 3/7 Requirements · G2 pending: Permission Matrix, client sign-off
```

### B. قوالب المخرجات
`Templates/project/`، صفحة لكل قالب، بيتقرا وقت الحاجة بس ومابيتحقنش في الـ context.

| القالب | بيغطي | Minimum | Standard | Advanced |
|---|---|---|---|---|
| `00-brief.md` | المشكلة · العميل · القيمة · النموذج · التكلفة · المخاطر | ✅ | ✅ | ✅ |
| `01-scope.md` | Vision · MVP · Out-of-scope · الأدوار · مقاييس النجاح | ✅ | ✅ | ✅ |
| `02-requirements.md` | متطلبات مرقّمة + Acceptance · NFR · Business rules · Permission Matrix | مدموج في scope | ✅ | ✅ |
| `03-plan.md` | Milestones · تقديرات بمدى · Risk Register · سجل Change Requests | ✅ | ✅ | ✅ |
| `04-design.md` | Sitemap · User flows · الـ states · مرجع الـ design system | — | ✅ | ✅ |
| `05-blueprint.md` | Architecture overview · ERD · API contracts · روابط الـ ADR · قرارات الأمان | — | ✅ | ✅ |
| `06-qa.md` | Critical journeys · Test plan · UAT sign-off | — | ✅ | ✅ |
| `07-release.md` | البيئات · CI/CD · خطوات النشر · Rollback · فحص بعد النشر | ✅ | ✅ | ✅ |
| `08-operations.md` | Monitoring · Backups + اختبار restore · Incident · Support · Handover | مدموج في release | ✅ | ✅ |

Minimum = 4 ملفات. ده اللي يناسب مشروع صغير من غير بيروقراطية.

### C. الـ Gates

| Gate | الشرط | بيستخدم من الموجود |
|---|---|---|
| **G1 Go / No-Go** | client: فحص Freelancer-Trap + عرض + scope موقّع + deposit · own product: مشكلة وعميل ودليل ونموذج دخل | `quote` · `business-developer` · `idea` · `project-kickoff.md` |
| **G2 Scope** | MVP و Out-of-scope · متطلبات مرقّمة بـ Acceptance · موافقة صاحب القرار | `senior-pm` · `business-analyst` · `requirements-scoping.md` |
| **G3 Technical** | Blueprint · ADRs · Milestones وتقديرات · Threat model لو فيه auth أو فلوس أو بيانات شخصية | `architecture-decision` · `cto` · `estimation.md` |
| **G4 Release** | critical journeys متختبرة · security checklist · UAT sign-off · خطة rollback | `qa-tester` · `security-reviewer` · `prelaunch-security-checklist.md` |
| **G5 Production** | النشر نجح واتحقق منه · monitoring · backup + restore متجرّب · runbook | `devops-sre` · `go-live-cutover.md` · `backups-restore.md` |
| **G6 Closure** | handover · الفاتورة الأخيرة · بداية الضمان · عرض retainer | `client-handover.md` · `maintenance-contracts-sla.md` · `proposal-writer` |

G6 مش في المحادثة، وهو أهم واحد ليك: نقطة ثابتة في كل مشروع بيتعرض فيها retainer، وده مصدر الـ recurring revenue الناقص.

كل Gate: السكريبت بيتحقق من الأدلة (الملف موجود وأقسامه مليانة · الفحوصات اشتغلت)، وبعدها موافقة المالك بـ `AskUserQuestion`، وتتسجّل بالتاريخ. الموافقة على Gate ما بتمتدش للي بعده.

### D. skill واحد يقود الدورة
`/sabry-kit:kit-project` بـ: `init` (النوع والمستوى، وينشئ الملفات والحالة) · `status` (إحنا فين والناقص إيه) · `next` (يشغّل مرحلة: يستدعي الأدوار والـ playbooks المناسبة عبر `kit-orchestrate` ويملأ قوالبها) · `gate` (يتحقق ويطلب الموافقة) · `change` (change request بأثره على الوقت والسعر).

`init --adopt` للمشاريع الشغالة: يستنتج المرحلة من الريبو بدل ما يبدأ من الصفر.

### E. تنبيه خفيف
لو فيه كود بيتكتب والمشروع لسه ما عدّاش G3: تنبيه مش منع. بيتقفل من الـ profile.

### F. بعد كده
- جدول واحد لكل المشاريع (المرحلة · الـ Gate الواقف · الموعد) عبر Shared Memory.
- نسخ PDF للعميل (Requirements · UAT sign-off · Handover) بنفس renderer بتاع `quote`. ده مبرر ظاهر لسعر أعلى.
- مزامنة الـ backlog مع GitHub Issues و Milestones.

## اللي مش هناخده من المحادثة

| المقترح هناك | ليه لأ |
|---|---|
| شجرة 30 ملف لكل مشروع | Solo و 10+ مشروع: محدش هيحدّثها. 9 قوالب بحد أقصى، و 4 في Minimum |
| SRS + Functional + Non-Functional + Acceptance في ملفات منفصلة | نفس المعلومة 4 مرات. ملف متطلبات واحد |
| بيئة Development منفصلة غير Local و Staging | مالهاش لزوم على VPS واحد لفريق من شخص |
| 40 بند إلزامي لكل مشروع | المستوى هو اللي يحدد. مشروع أسبوعين مش زي منصة حكومية |
| Figma كمخرج إلزامي | الكيت عندها design systems جاهزة بالكود. الـ flows والـ states مكتوبة تكفي في أغلب المشاريع |

## مراحل التنفيذ (تقدير مبدئي)

| المرحلة | المحتوى | التقدير | أكبر مجهول |
|---|---|---|---|
| P1 Spine | `project.md` + `kit_project.py` + سطر الـ brief + skill بـ `init` / `status` / `gate` + اختبارات | 1–2 جلسة | شكل ملف الحالة اللي يتقرا بسهولة ومايكبرش |
| P2 Templates | الـ 9 قوالب + المستويات + `next` موصّل بـ `kit-orchestrate` | 1–2 جلسة | طول القالب: قصير يتملي فعلاً، ولا شامل |
| P3 Traceability | أرقام المتطلبات → `.agents/plans` → الاختبارات + تنبيه G3 + `change` | 1 جلسة | مايزودش تكلفة الـ context (هدف خطة v3) |
| P4 Portfolio + PDFs | جدول كل المشاريع + مستندات العميل | 1–2 جلسة | قراءة حالة مشاريع في ريبوهات تانية |

## المخاطر

| الخطر | التخفيف |
|---|---|
| زيادة الـ context الثابت | سطر واحد في الـ brief؛ القوالب والـ Gates بتتقرا وقت الحاجة بس |
| بيروقراطية تبطّأ الشغل | المستويات، و Minimum بـ 4 ملفات، والتنبيه مش منع |
| المشاريع الشغالة ماتتبنّاش الطبقة | `init --adopt` |
| تكرار مع `kit_plans.py` و `Plan/Progress` | الـ spine بيشاور عليهم، مابيبدّلهمش: الحالة للمشروع، والـ plans للمهام |

## قرارات المالك (2026-12-29)

| القرار | الاختيار | الأثر |
|---|---|---|
| حجم الحل | Spine كامل (A–E) | 4 مراحل تنفيذ |
| أول نوع مشاريع | client و product من أول نسخة | P2 أطول: `00-brief` و `08-operations` بنسختين، وبنود G1 و G6 مختلفة لكل نوع |
| مكان المستندات | `Plan/Project/` | مفيش تعديل على عرف الكيت |

التصميم بعد القرارات بسّط حاجتين عن المقترح فوق: المراحل بقت 6 (واحدة لكل Gate) بدل 7، وتعريف الـ Gates في ملف واحد `gates.json` بدل ما يتوزع على القوالب.
