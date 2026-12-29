# Project spine

- Status: active
- Goal: الكيت تدير المشروع من أوله لآخره: حالة للمشروع، 6 Gates، قوالب مخرجات، و skill واحد يقود الدورة، لمشاريع العملاء والمنتجات الخاصة
- Started: 2026-12-29
- Design: `Plan/2026-12-29-project-spine-design.md` (المرجع لكل مهمة تحت) · Diagnosis: `Plan/2026-12-29-project-lifecycle-gap.md`

## Phase 1: P1 Spine
Acceptance: kit_project.py بيعمل init و status و gate على مشروع تجريبي للنوعين، وسطر Project بيظهر في الـ session brief، واختباراته عادّية
- [x] موافقة المالك على التصميم وكلمة "نفّذ" قبل أي كود
- [x] `skills/kit-project/gates.json`: الـ 6 مراحل، جدول المستندات (Gate + مستويات + نسخ النوع)، وبنود كل Gate بالنص والأنواع والمستويات، حسب قسم 1 و 4 في التصميم. بنود client مأخوذة من `Playbooks/practices/project-kickoff.md` و `client-handover.md` و `prelaunch-security-checklist.md` مش من الذاكرة
- [x] `hooks/kit_project.py` أمر `init`: يكتب `.agents/project.md` من `gates.json` مفلتر بالنوع والمستوى (المجلد `Plan/Project/` بيتنشئ مع أول مستند)؛ يرفض لو الملف موجود أو symlink (نفس فحص `kit_plans.cmd_new`)؛ `--phase N` يسجّل الـ Gates اللي قبله `adopted`
- [x] `kit_project.py` أمر `status` و `status --json`: النوع، المستوى، المرحلة (أول Gate مفتوح)، بنود الـ Gate الحالي، وحالة كل مستند مطلوب (موجود · فيه TBD · ناقص). القراية بـ `kit_plans.parse` من غير parser جديد
- [x] `kit_project.py` أمر `check G<n>`: exit 1 مع قائمة الناقص لو فيه checkbox مفتوح، مستند مطلوب مش موجود، أو `TBD` خارج الـ code blocks
- [x] `kit_project.py` أمر `gate G<n> --approve` و `--waive "<reason>"`: يرفض لو الـ Gate اللي قبله مفتوح؛ `--approve` يرفض لو `check` فشل؛ يكتب `passed <date>` أو `waived <date>: <reason>` في عنوان الـ Gate
- [x] `brief_line(root)` في `kit_project.py` و switch `project_spine` في `kit_config.DEFAULTS`؛ `hooks/project-brief.py` يضيف السطر بعد سطر الـ plan. من غير ملف حالة: مفيش سطر
- [x] `hooks/test_kit_project.py` (unittest، نفس أسلوب `test_kit_plans.py`): init للنوعين وللمستويات الثلاثة · Minimum بيطلّع 4 مستندات بس · gate بيرفض مع TBD ومع checkbox مفتوح ومع Gate سابق مفتوح · waive و adopt بيتسجلوا · سطر الـ brief بيظهر ويختفي بالـ switch · ملف حالة symlink بيتجاهل
- [x] تشغيل كل `hooks/test_*.py` و `hooks/verify-hooks.py` والتأكد إن مفيش اختبار قديم اتكسر

## Phase 2: P2 Templates and skill
Acceptance: /sabry-kit:kit-project بيمشّي مشروع client ومشروع product من Discovery لـ Closure في تجربة كاملة، وكل مستند مطلوب له قالب
- [ ] `Templates/project/`: 11 قالب (9 مستندات، و `00-brief` و `08-operations` كل واحد بنسختين `.client` و `.product`)، صفحة لكل قالب، الخانات `TBD`، والمتطلبات مرقّمة `R1…`. المحتوى من الـ playbooks الموجودة (كل قالب يذكر الـ playbook اللي جاي منه)
- [ ] اختبار في `test_kit_project.py`: كل مستند في `gates.json` له قالب في `Templates/project/` لكل نوع، ومفيش قالب من غير مستند
- [ ] `skills/kit-project/phases.md`: لكل مرحلة ونوع، الأدوار والـ playbooks والقوالب، حسب جدول قسم 6 في التصميم
- [ ] `skills/kit-project/SKILL.md` (في حدود 110 سطر): `init` · `status` · `next` · `gate` · `change`، وإمتى ما يتستخدمش (مهمة واحدة أو feature: `kit-orchestrate`)
- [ ] سطر في `skills/kit-orchestrate/SKILL.md`: لو الـ brief فيه `Project:`، الـ handoff يبدأ بالمرحلة وبأرقام `R` بتاعة المشروع
- [ ] `Playbooks/INDEX.md` (Project level) و `Playbooks/practices/project-kickoff.md`: Level و kickoff note يشاوروا على `.agents/project.md` و `Plan/Project/00-brief.md`، والـ memory تفضل fallback
- [ ] القاعدة في `rules/knowledge-and-plans.md` (سطرين بالكتير، قسم 7 في التصميم)، وقياس حجم الـ rules المحقونة قبل وبعد
- [ ] eval `evals/kit-project-fires/` (prompt + grader `tool_used` زي `kit-debt-fires`) بطلب بكلام المالك من غير اسم الـ skill
- [ ] تجربة كاملة في مجلدين مؤقتين تحت `.agents/scratch/`: مشروع client بمستوى Standard ومشروع product بمستوى Minimum، من `init` لحد `gate G6`، وتسجيل اللي وقف أو كان تقيل
- [ ] `README.md` و `README.en.md` (جدول الـ skills وصف الميزة)، `CHANGELOG.md`، النسخة في `.claude-plugin/plugin.json` و `.codex-plugin/plugin.json` و `kimi.plugin.json`، وتشغيل `hooks/build_adapters.py` و `hooks/test_adapters.py`
- [ ] `code-reviewer` على الـ diff بـ context نضيف (التغيير أكبر من 150 سطر)، وتصليح الـ blockers

## Phase 3: P3 Traceability and reminder
Acceptance: كل متطلب R له حالة في تقرير coverage، وتنبيه واحد غير مانع بيظهر لو كود اتكتب قبل G3
- [ ] `kit_project.py coverage`: يقرا أرقام `R` من `Plan/Project/02-requirements.md` (أو `01-scope.md` في Minimum) ويطلّع لكل رقم: مذكور في بند plan مقفول · مذكور في اسم اختبار · مش مذكور
- [ ] بند "كل متطلبات الـ MVP مقفولة" في G4 يتحقق منه `check G4` من `coverage` مش من checkbox يدوي
- [ ] hook `PreToolUse` على `Write|Edit|MultiEdit` (وضع `--remind` في `kit_project.py`): ملف كود والمشروع قبل G3 → تنبيه واحد في الجلسة، غير مانع، بيتقفل بـ `project_spine`؛ مستندات `Plan/` و `.agents/` مستثناة
- [ ] اختبارات للـ coverage وللتنبيه (مرة واحدة · مايظهرش بعد G3 · مايظهرش من غير ملف حالة)، وتسجيل الـ hook في `hooks/hooks.json` و `verify-hooks.py` و `hooks/README.md`
- [ ] أمر `change` في الـ skill يكتب في سجل Change Requests في `03-plan.md` حسب `Playbooks/practices/change-requests.md`

## Phase 4: P4 Portfolio and client documents
Acceptance: جدول واحد بحالة كل المشاريع، ونسخة PDF للعميل من مستند واحد على الأقل
- [ ] تصميم قصير في `Plan/` قبل البدء: حالة كل مشروع تتكتب فين في Shared Memory وإمتى (عند كل `gate`)، وإيه اللي مايتكتبش (أسعار · بيانات عميل)
- [ ] `kit-project status --all`: جدول بالمشروع، النوع، المرحلة، الـ Gate الواقف، وآخر تحديث
- [ ] PDF للعميل من `02-requirements.md` و UAT sign-off و Handover: قرار renderer (توسيع `skills/quote/render.py` ولا renderer للـ markdown) بـ `architecture-decision`
- [ ] اختبارات، README، CHANGELOG، نسخة

## Notes
Decisions, blockers and anything the next session must know.

- الخطة هنا في `Plan/` مش في `.agents/plans/`: ريبو الكيت نفسه بيعمل ignore لـ `.agents/*`، فأي plan هناك مابيتحفظش. نفس مكان خطط الكيت اللي قبل كده.
- 2026-12-29 قرارات المالك: Spine كامل · النوعين client و product من أول نسخة · المستندات في `Plan/Project/`.
- 2026-12-29 `main` اتحدث لـ 0.8.0 (كله `ops-dashboard-ui`) واتدمج في الـ branch. النسخة الجاية للـ spine: 0.9.0.
- المراحل 6 مش 7: كل مرحلة بيقفلها Gate واحد، والمرحلة الحالية بتتحسب من أول Gate مفتوح.
- متساب بقصد: نوع `internal` · مزامنة GitHub Issues · منع الكتابة قبل الـ Gate.
- التقدير: P1 من 1 لـ 2 جلسة · P2 من 2 لـ 3 (النوعين) · P3 جلسة · P4 من 1 لـ 2. أكبر مجهول في P2: طول القالب اللي يتملي فعلاً.
- 2026-12-29 المالك قال "نفّذ P1 و P2 ورا بعض". P1 خلصت: 17 اختبار في `test_kit_project.py`، وكل `hooks/test_*.py` (30 ملف) و `verify-hooks.py` (81) عدّوا.
- تعديلات على التصميم ظهرت وقت التنفيذ، من الـ playbooks الموجودة: (1) أرقام المتطلبات `SCOPE-01` مش `R1` (عرف `requirements-scoping.md` و `definition-of-done.md` و `change-requests.md`). (2) توقيع الـ scope والعرض والـ deposit في G2 مش G1، لأن التسعير بييجي بعد scope مكتوب؛ G1 للعميل بقى تأهيل الصفقة. (3) الـ kickoff وملكية الحسابات في G3. (4) `07-release.md` في G4 (خطة النشر والـ rollback قبل النشر)، `08-operations.md` في G5، ومستند عاشر `09-handover.md` للـ client في G6. (5) القوالب و `gates.json` جوه `skills/kit-project/` عشان الـ skill يشتغل لما يتنسخ لـ Codex و Kimi و Cline.
- المشروع بيحتفظ بقائمة البنود اللي بدأ بيها: `gates.json` بيتقرا عند `init` بس، فتحديث الكيت مابيغيّرش Gates مشروع شغال.
