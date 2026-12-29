# تصميم: Project Spine

- **التاريخ:** 2026-12-29 · **مبني على:** `Plan/2026-12-29-project-lifecycle-gap.md` · **نسخة الكيت:** 0.8.0
- **قرارات المالك:** Spine كامل · النوعين (client و product) من أول نسخة · المستندات في `Plan/Project/`
- **خطة التنفيذ:** `Plan/2026-12-29-project-spine-plan.md`
- **الحالة:** تصميم مستني الموافقة. مفيش كود اتكتب.

## الفكرة في سطر

ملف حالة واحد لكل مشروع فيه 6 Gates بـ checkboxes، سكريبت بيتحقق منها، وسطر في الـ session brief بيقول إحنا فين. كل اللي بيتعمل جوه المرحلة بيستخدم الأدوار والـ playbooks الموجودة.

## 1. المراحل والـ Gates (واحد لواحد)

| # | المرحلة | الـ Gate اللي بيقفلها | client | product |
|---|---|---|---|---|
| 1 | Discovery | **G1 Go / No-Go** | فحص Freelancer-Trap · عرض · scope موقّع · deposit · kickoff note | مشكلة · عميل مستهدف · دليل طلب · نموذج دخل وتسعير · شرط الإيقاف |
| 2 | Scope | **G2 Scope** | MVP و Out-of-scope · متطلبات مرقّمة بـ Acceptance · موافقة صاحب القرار | نفس المحتوى · الموافقة من المالك |
| 3 | Blueprint | **G3 Technical** | Design · Architecture · ADRs · Milestones وتقديرات · مخاطر | نفسه |
| 4 | Build & QA | **G4 Release** | كل متطلبات الـ MVP مقفولة · critical journeys متختبرة · security checklist · UAT sign-off من العميل | نفسه · القبول من المالك أو beta |
| 5 | Release | **G5 Production** | النشر متحقق منه · monitoring · backup + restore متجرّب · rollback مكتوب | نفسه |
| 6 | Closure | **G6 Closure** | handover · الفاتورة الأخيرة · بداية الضمان · عرض retainer | launch: billing شغال · ToS و Privacy · onboarding · analytics · قناة support |

المرحلة الحالية = أول Gate لسه ما اتقفلش. مش بتتخزن لوحدها.

## 2. ملف الحالة `.agents/project.md`

Committed، وبنفس شكل الـ checkbox plan عشان `kit_plans.parse` يقراه من غير parser جديد.

```md
# Project: Acme CRM

- Type: client
- Level: standard
- Started: 2026-12-29

## G1 Go / No-Go — passed 2026-12-30
- [x] `Plan/Project/00-brief.md` مكتوب ومن غير TBD
- [x] السعر وشروط الدفع وفحص Freelancer-Trap في الـ brief
- [x] Scope موقّع و deposit وصل

## G2 Scope
- [x] `Plan/Project/01-scope.md` مكتوب ومن غير TBD
- [ ] `Plan/Project/02-requirements.md` مكتوب ومن غير TBD
- [ ] صاحب القرار وافق على الـ scope (الاسم والتاريخ في المستند)
```

- عنوان الـ Gate بياخد واحدة من: `passed <date>` · `waived <date>: <reason>` · `adopted <date>`.
- **Level** بقى مصدره الملف ده. `Playbooks/INDEX.md` و `project-kickoff.md` (اللي بيقولوا دلوقتي `.agents/memory/`) هيشاوروا عليه، والـ memory تفضل fallback للمشاريع القديمة.

## 3. تعريف الـ Gates: مصدر واحد

`skills/kit-project/gates.json` فيه: المراحل · المستندات (أنهي Gate · أنهي مستويات) · بنود كل Gate (النص · الأنواع · المستويات). `init` بيفلتر بالنوع والمستوى ويكتب الـ checkboxes في ملف الحالة. مفيش تعريف تاني في أي مكان.

## 4. المستندات والقوالب

القوالب في `Templates/project/`، وبتتكتب في المشروع تحت `Plan/Project/` بلغة المالك. المستند بيتنشئ وقت مرحلته، مش stubs فاضية عند `init`.

| المستند | Gate | Minimum | Standard | Advanced | نسخة لكل نوع |
|---|---|---|---|---|---|
| `00-brief.md` | G1 | ✅ | ✅ | ✅ | `.client` و `.product` |
| `01-scope.md` | G2 | ✅ (ومعاه المتطلبات) | ✅ | ✅ | مشترك |
| `02-requirements.md` | G2 | — | ✅ | ✅ | مشترك |
| `03-plan.md` | G3 | ✅ | ✅ | ✅ | مشترك |
| `04-design.md` | G3 | — | ✅ | ✅ | مشترك |
| `05-blueprint.md` | G3 | — | ✅ | ✅ | مشترك |
| `06-qa.md` | G4 | — | ✅ | ✅ | مشترك |
| `07-release.md` | G5 | ✅ (ومعاه التشغيل) | ✅ | ✅ | مشترك |
| `08-operations.md` | G6 | — | ✅ | ✅ | `.client` و `.product` |

- Minimum = 4 ملفات. البنود اللي مالهاش مستند في Minimum بتبقى checkboxes في ملف الحالة بس.
- الخانة الفاضية في القالب مكتوب فيها `TBD`. المستند ما يعدّيش الـ Gate وفيه `TBD` خارج الـ code blocks.
- المتطلبات مرقّمة `R1`, `R2`… بنفس عرف "Requirement coverage" الموجود في القواعد.

## 5. السكريبت `hooks/kit_project.py`

| الأمر | بيعمل إيه |
|---|---|
| `init --type client\|product --level … --name … [--phase N]` | يكتب ملف الحالة من `gates.json` وينشئ `Plan/Project/`. `--phase N` لمشروع شغال: الـ Gates اللي قبله بتتسجّل `adopted` |
| `status [--json]` | النوع · المستوى · المرحلة · بنود الـ Gate الحالي · والمستندات (موجود · فيه TBD · ناقص) |
| `check G<n>` | exit 0 أو 1 مع قائمة الناقص: checkbox مفتوح · مستند مش موجود · `TBD` |
| `gate G<n> --approve` | يشغّل `check`؛ لو عدّى يسجّل `passed <date>`. يرفض لو الـ Gate اللي قبله مفتوح |
| `gate G<n> --waive "<reason>"` | يعدّي بقرار المالك ويسجّل السبب. بيظهر مختلف في `status` |
| `brief_line(root)` | بيستورده `project-brief.py`، زي `kit_plans.brief_line` |

سطر الـ brief (واحد، بحد أقصى ~220 حرف):

```text
- Project: client · Standard · phase 2/6 Scope · G2 next → `Plan/Project/02-requirements.md` (1/3 done). `/sabry-kit:kit-project` runs the phase.
```

Switch واحد: `"project_spine": false` أو `SABRY_KIT_PROJECT_SPINE=0`. مفيش ملف حالة = مفيش سطر ولا أي أثر.

## 6. الـ skill `/sabry-kit:kit-project`

| الأمر | بيعمل إيه |
|---|---|
| `init` | يسأل النوع والمستوى بـ `AskUserQuestion` (أو يستنتج المستوى من إشارات `Playbooks/INDEX.md`)، ويشغّل السكريبت. مشروع شغال: يقترح المرحلة من الريبو ويسأل |
| `status` | يشغّل `status` ويعرض جدول: المرحلة · الناقص · الخطوة الجاية |
| `next` | يقرا قسم المرحلة الحالية بس من `phases.md`، يشغّل أدوارها، ويكتب مستنداتها من القوالب |
| `gate` | يشغّل `check`، يعرض الأدلة، يطلب موافقة المالك بـ `AskUserQuestion`، وبعدها `--approve` أو `--waive` |
| `change` | change request: إيه وليه وأثره على الوقت والسعر، ويتسجّل في `03-plan.md` |

`skills/kit-project/phases.md`: لكل مرحلة ونوع، الأدوار والـ playbooks والقوالب.

| المرحلة | client | product |
|---|---|---|
| Discovery | `business-developer` → `quote` → `project-kickoff.md` | playbook `idea`: `market-researcher` → `senior-pm` → `business-analyst` → `cto` |
| Scope | `senior-pm` + `business-analyst` · `requirements-scoping.md` | نفسه |
| Blueprint | (`ui-ux` ∥ `cto` مع `architecture-decision`) → `delivery-manager` · `estimation.md` | نفسه |
| Build & QA | playbook `feature` لكل milestone → `qa-tester` ∥ `security-reviewer` → UAT | نفسه |
| Release | playbook `release` · `go-live-cutover.md` · `backups-restore.md` | نفسه |
| Closure | `client-handover.md` · `maintenance-contracts-sla.md` · `proposal-writer` (عرض retainer) | `growth-strategist` (تسعير · onboarding) · billing · ToS و Privacy |

وضع العمل ما اتغيّرش: من غير "نفّذ"، مرحلة Build بتطلّع خطة ومهام مش كود.

## 7. قاعدة واحدة في `rules/knowledge-and-plans.md`

سطرين بالكتير: سطر `Project:` في الـ brief هو المرجع للمرحلة · الانتقال بين المراحل من `gate` بس · مشروع جديد كامل من غير ملف حالة → اعرض `init` مرة واحدة.

## 8. بعد النسخة الأولى

| المرحلة | المحتوى |
|---|---|
| P3 | `kit_project.py coverage`: كل `R` في المتطلبات وحالته في الـ plans والاختبارات · تنبيه واحد في الجلسة (غير مانع) لو كود اتكتب قبل G3 |
| P4 | جدول كل المشاريع عبر Shared Memory · PDF للعميل. التصميم التفصيلي عند بداية P4 |

## اللي اتساب بقصد

- نوع ثالث `internal` للأدوات الداخلية: محدش طلبه. يتضاف كسطور في `gates.json` لما يتحتاج.
- مزامنة GitHub Issues و Milestones: الـ backlog هيفضل في `03-plan.md` و `.agents/plans`.
- منع الكتابة قبل الـ Gate: تنبيه بس. المنع بيخلّي الناس تلف حوالين النظام.
- توقيع أو قفل للموافقات: الموافقة سطر بتاريخ في ملف committed، والـ git history هو السجل.

## التأثير على الموجود

| الملف | التغيير |
|---|---|
| `hooks/project-brief.py` | سطر `Project:` بعد سطر الـ plan |
| `hooks/kit_config.py` | switch `project_spine` في `DEFAULTS` |
| `Playbooks/INDEX.md` · `practices/project-kickoff.md` | Level و kickoff note يشاوروا على الـ spine |
| `skills/kit-orchestrate/SKILL.md` | سطر: لو فيه `Project:` في الـ brief، الـ handoff يذكر المرحلة والـ R بتاعة المشروع |
| `rules/knowledge-and-plans.md` | القاعدة في بند 7 |
| `README.md` · `README.en.md` · `CHANGELOG.md` · الـ 3 manifests · adapters | skill جديد ونسخة جديدة |
| `hooks/kit_plans.py` | مفيش تغيير؛ `parse` بيتستورد زي ما هو |
