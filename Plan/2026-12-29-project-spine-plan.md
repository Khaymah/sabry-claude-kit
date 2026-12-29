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
- [x] `skills/kit-project/templates/`: 11 قالب لـ 10 مستندات (`00-brief` بنسختين `.client` و `.product`)، الخانات `TBD` بتلميح، والمتطلبات مرقّمة `SCOPE-01…`. كل قالب يذكر الـ playbooks اللي جاي منها
- [x] اختبار في `test_kit_project.py`: كل مستند في `gates.json` له قالب لكل نوع ومفيش قالب من غير مستند، و `references/phases.md` مغطّي كل Gate ومستند
- [x] `skills/kit-project/references/phases.md`: لكل مرحلة ونوع، المستندات والـ playbooks والأدوار وترتيبها
- [x] `skills/kit-project/SKILL.md` (92 سطر): `init` · `status` · `next` · `gate` · `change`، وإمتى ما يتستخدمش (مهمة واحدة أو feature: `kit-orchestrate`)
- [x] سطر في `skills/kit-orchestrate/SKILL.md`: لو الـ brief فيه `Project:`، الـ handoff يذكر المرحلة وبنود `SCOPE` اللي الشغل بيخدمها
- [x] `Playbooks/INDEX.md` (Project level) و `Playbooks/practices/project-kickoff.md`: Level من `.agents/project.md` والـ kickoff note في `Plan/Project/03-plan.md`، والـ memory fallback
- [x] القاعدة في `rules/knowledge-and-plans.md`: بند واحد (332 حرف) بيتحقن كل جلسة
- [x] eval `evals/kit-project-fires/` (prompt + grader `tool_used`) بطلب بكلام المالك من غير اسم الـ skill. اتكتب ومتشغّلش (شوف Notes)
- [x] تجربة في مجلدات مؤقتة تحت `.agents/scratch/`: client بمستوى Standard و product بمستوى Minimum، وتسجيل اللي وقف أو كان تقيل، وتصليحه، وإعادة تجربة الـ product (النتيجة في Notes)
- [x] `README.md` و `README.en.md`، `CHANGELOG.md`، النسخة 0.9.0 في الـ manifests، و `hooks/build_adapters.py`
- [x] `code-reviewer` على الـ diff بـ context نضيف، وتصليح الـ blockers

## Phase 3: P3 Traceability and reminder
Acceptance: كل بند SCOPE له حالة في تقرير coverage، وتنبيه واحد غير مانع بيظهر لو كود اتكتب قبل G3
- [x] `kit_project.py coverage`: يقرا بنود `SCOPE-NN` من `Plan/Project/01-scope.md` ويطلّع لكل بند: `done` (كل بنود الخطط اللي بتذكره متعلّمة) · `open` · `untracked`، وملفات الاختبار اللي بتذكره
- [x] بند G4 عن الـ scope بقى محسوب: `check G4` بيقراه من `coverage` مش من checkbox يدوي، و `--approve` بيعلّمه
- [x] hook `PreToolUse` على `Write|Edit|MultiEdit` (`kit_project.py --remind`): ملف كود والمشروع قبل G3 → ملاحظة واحدة في الجلسة، غير مانعة، بتتقفل بـ `project_spine`؛ الملفات تحت `.agents/` وغير الكود مستثناة
- [x] اختبارات للـ coverage وللتنبيه (مرة واحدة · مايظهرش بعد G3 · مايظهرش من غير ملف حالة · input غلط)، وتسجيل الـ hook في `hooks/hooks.json` و `verify-hooks.py` و `hooks/README.md`
- [x] أمر `change`: `status` بيعرض الـ change requests من سجل `03-plan.md` بحالتها، و `status --json` بيدّي الرقم الجاي، والـ skill بيكتب الصف برقمه

## Phase 4: P4 Portfolio and client documents
Acceptance: جدول واحد بحالة كل المشاريع، ونسخة PDF للعميل من مستند واحد على الأقل
- [x] تصميم قصير قبل البدء في `Plan/2026-12-29-project-spine-design.md` (قسم "كل المشاريع ونسخة العميل"): الحالة بتتكتب في `/owner/portfolio.md` بعد `init` وكل قرار `gate`، ومفيش اسم عميل ولا سعر ولا نص بنود
- [x] جدول كل المشاريع: `kit_project.py portfolio` بيطلّع سطر المشروع، وأمر `portfolio` في الـ skill بيخزّنه في Shared Memory ويعرض الجدول بالأقدم أولاً
- [x] PDF للعميل: `skills/kit-project/render.py` للـ scope والمتطلبات وقسم الـ UAT ومحضر التسليم. قرار الـ renderer في `Plan/ADR/0001-client-pdf-from-markdown.md`
- [x] اختبارات (`test_project_pdf.py` · اختبار سطر الـ portfolio)، README، CHANGELOG، جوه نسخة 0.9.0

## Phase 5: P5 Plain talk
Acceptance: جملة عادية من المالك في مشروع له حالة بتوصل للخطوة الصح من غير ما يسمّي أمر، وسؤال صغير مابيحمّلش الـ skill
- [x] سطر التوجيه في ملخص الجلسة (`kit_project.route_line`) وسطر "no project state yet" للفولدر اللي فيه كود
- [x] جمل تشغيل للأحداث في وصف الـ skill، وجدول "The owner says" في أوله
- [x] اختبار `test_brief_says_what_a_plain_sentence_does` و 4 eval cases (`kit-project-plain-fact` · `-change` · `-criteria` · `-quiet`)
- [x] README، CHANGELOG، التصميم (قسم "الوضع التلقائي")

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
- 2026-12-29 P2 خلصت. التجارب: (1) product بمستوى Minimum وقف عند G1 بـ 42 `TBD`، و client بمستوى Standard عدّى G1 ووقف عند G2 بـ 12 `TBD` كلها نواقص حقيقية في الـ scope. (2) بعد تصليح القوالب والـ skill، agent جديد مشّى الـ product من `init` لـ G6: الـ 6 Gates عدّوا و 0 `TBD`. الجدول الكامل في قسم 9 من التصميم.
- `code-reviewer` بسياق نضيف: blocker واحد (نص `Type` و `Level` من ملف الحالة كان بيدخل الـ session brief من غير فحص) و 3 إصلاحات (code block مش مقفول بيخبّي `TBD` · Gate بنوده اتمسحت بيختفي · `gate` بيقع على bytes مش UTF-8). كلهم اتصلّحوا ومعاهم 8 اختبارات: `test_kit_project.py` بقى 27.
- eval `kit-project-fires` اتشغّل مرة واحدة: score 1.00 (الـ skill اشتغل من طلب بكلام المالك)، تكلفة $0.13.
- **متجرّبش:** client من G3 لـ G6 · product بمستوى Standard أو Advanced · مشروع حقيقي فيه أسئلة للمالك · آخر تعديلات القوالب (بعد التجربة التانية) اتراجعت بالقراية بس.
- ملاحظة من التجربة تستاهل قرار في P3: مشروع فيه فلوس وأرقام مرضى اتعمل Minimum بكلمة المالك؛ الـ skill بينبّه مرة واحدة وبيكمّل. كفاية ولا يبقى فيه بند في G1؟
- 2026-12-29 المالك اختار "كمّل P3 على نفس الـ branch". P3 خلصت جوه نسخة 0.9.0 (لسه ما اتدمجتش). `test_kit_project.py` بقى 35 اختبار واتسجّل في `verify-hooks.py`.
- قرارات P3: (1) الـ Gate بيتحسب من الخطط بس، والاختبارات اللي بتذكر رقم البند معلومة في التقرير مش شرط. (2) رقم البند في بند الخطة أو في عنوان الـ phase بتاعه. (3) الخطط الملغية مابتتحسبش. (4) بند اتبنى قبل دخول المشروع الـ spine بياخد بند خطة واحد متعلّم بدليله. (5) تكلفة الـ hook على كل تعديل ملف: حوالي 50ms (إقلاع Python).
- **متجرّبش في P3:** الـ hook جوه جلسة Claude Code حقيقية (اتجرّب بنفس الـ payload من الاختبارات بس) · `coverage` على ريبو كبير · الـ skill بعد تعديلات P3 ما اتمشّاش بـ agent.
- `code-reviewer` على P3 بسياق نضيف: 2 blockers (خطة تالفة أو كبيرة كانت بتخلّي بند يبان `done` · رقم بند من آلاف الخانات كان بيوقّع ملخص الجلسة كله) و 8 إصلاحات، كلهم اتصلّحوا. قاعدة الـ code blocks اتنقلت لـ `kit_plans.open_lines` وبقت مشتركة مع الخطط (block مش مقفول مابيخبّيش اللي بعده)، و `project-brief.py` بقى يحمي نفسه لو سطر المشروع وقع.
- بنود الـ scope بتتعدّ من عناوين `### SCOPE-NN` بس، فذكر رقم في Out of scope أو في سجل التغييرات مابيعملش بند مطلوب.
- 2026-12-29 المالك اختار "كمّل P4 على نفس الـ branch". P4 خلصت جوه نسخة 0.9.0: `kit_project.py portfolio` · `skills/kit-project/render.py` · أمرين `portfolio` و `pdf` في الـ skill. `test_kit_project.py` بقى 38 اختبار و `test_project_pdf.py` 11.
- قرارات P4: (1) جدول المشاريع ملف واحد `/owner/portfolio.md` بيكتبه الـ skill بأدوات Shared Memory، لأن token الـ hooks صلاحيته `lessons:write` بس. (2) الـ slug من الـ git remote عشان يبقى نفس السطر من أي جهاز. (3) renderer صغير فوق Chrome بتاع الـ quote (`Plan/ADR/0001-client-pdf-from-markdown.md`). (4) نسخة التوقيع بـ `--sign`: خانات `TBD` في قسم التوقيع بس بتطلع فاضية، والمستند بيفضل مفتوح لحد التوقيع.
- `code-reviewer` على P4 بسياق نضيف: blocker واحد (نسخة التوقيع ماكانتش بتطلع) و 6 إصلاحات، كلهم اتصلّحوا. تجربة agent لخطوات `pdf` و `portfolio`: مشيت صح و 8 نقط غموض في النص اتصلّحوا.
- فحص الـ `TBD` بقى `(?<![A-Za-z])TBD(?![A-Za-z])` بدل `\bTBD\b`: `الـTBD` و `__TBD__` بقوا بيفتحوا المستند. ده بيأثر على الـ Gates كمان، مش الـ PDF بس.
- **متجرّبش في P4:** الكتابة الفعلية في Shared Memory (الدمج اتجرّب dry run) · الـ PDF على Windows · مسار في اسمه `#` بيفشل برسالة واضحة من Chrome (من دالة الطباعة بتاعة الـ quote).
- **للمالك:** عناوين المستندات وتسمياتها (`Summary`, `Goal:`) بتفضل إنجليزي في المستند العربي لأن الـ agents بيسيبوها زي القالب. نسخة العميل بتطلع بيها كده. ترجمتها قرار في `next` (P2) مش في الـ renderer.
- 2026-12-29 المالك اختار "تجربة client كاملة الأول" و "ترجمها في المستند". العناوين والتسميات بقت بلغة المالك (`next` وملاحظة كل قالب)، واللي الكيت بيقراه بالاسم بيفضل زي ما هو.
- **تجربة client كاملة (agent، Standard، G1 لـ G6، مشروع وهمي "صيدليات النور"):** الـ 6 Gates عدّوا من نص الـ skill، 0 `TBD`، 10 مستندات، 3 نسخ توقيع PDF بعناوين عربي. `coverage` و `--section/--skip/--sign` اشتغلوا بالعناوين العربي. الـ `change` و الـ waive ما اتجرّبوش، والمنتج نفسه simulated.
- **اللي التجربة طلّعته واتصلّح:** (1) عنوان phase بيسمّي كذا بند كان بيغطّيهم كلهم، فبند محدش بناه يعدّي G4 → العنوان بيغطّي لما يسمّي بند واحد بس. (2) تاريخ ISO جوه جملة عربي كان بيتطبع معكوس → التاريخ بشرطتين ورقم التليفون ليهم اتجاههم (الوقت `10:30` والنسخة `1.0.2` و `11/12/2026` بيتطبعوا صح لوحدهم، والمدى `260-320` بيتساب للترتيب العربي؛ اتأكدت من مكان كل رقم في الـ PDF). (3) ملاحظة قالب أو سطر `Rules:` كان بيوقف الـ PDF ومابيوقفش الـ Gate → بقى بيفتح المستند في الاتنين. (4) قسم Estimate كان شايل الافتراضات والاستثناءات مع الساعات، فنسخة العميل بتطلع من غيرهم → اتفصلوا. (5) خانة "الموافقة متسجّلة فين" كانت بتطلع للعميل خانة فاضية → قسم لوحده بيتشال. (6) صفحة الـ UAT بتطلع بعنوان المستند الداخلي → `--title` وسطر "Against scope". (7) محضر التسليم كان بيطلّع عرض الصيانة والفاتورة → بيتشالوا. (8) سؤال "نبدأ المرحلة الجاية؟" بعد كل Gate → بقى اختيار في سؤال الـ Gate نفسه. (9) مكان الـ ADR كان متناقض → `Plan/ADR/` في المشروع. (10) حقيقة أقل من اللي الـ playbook بيطلبه بتتكتب زي ما هي والفجوة بتتقال في سؤال الـ Gate.
- **اتساب زي ما هو (معروف):** بنود الـ Gate اللي مش مستندات بتتعلّم بتعديل `project.md` بالإيد والسكريبت مابيتحققش من الدليل (ده دور الـ skill) · `coverage` بيعدّ ملف فيه `test.todo` كاختبار (معلومة مش شرط) · `kit_plans.py new` بيكتب `Phase 1 / Acceptance / Notes` إنجليزي · المرحلتين 4 و 5 بيطلبوا 5 لـ 6 playbooks قبل مستندين · `architecture-decision` لسه بيقول `Decisions/<Project>/`.
- **متجرّبش بعد إصلاحات التجربة:** الـ skill بالنص الجديد ما اتمشّاش تاني بـ agent · الكتابة الفعلية في Shared Memory · PDF على Windows · product بمستوى Standard أو Advanced · مشروع حقيقي.
- 2026-12-29 المالك اختار "نفّذ الوضع التلقائي". P5 اتنفّذ: التوجيه في سطر تاني تحت `- Project:` في ملخص الجلسة وفي وصف الـ skill، من غير hook جديد ولا rule بتتحقن في كل جلسة (أرخص من اللي اتقال للمالك: صفر تكلفة لفولدر من غير كود).
- **تجربة التوجيه (agent، 8 جمل عادية في 3 ريبوهات):** 6 اتوجّهوا صح (توقيع ودفع اتسجّلوا والبندين اتعلّموا · "وصلنا فين" · feature بره الـ scope بقت CR-01 · سؤال صغير و typo ما حمّلوش الـ skill · lead في ريبو منتج تاني ما اتعملوش init). الفجوة: طلب بيغيّر معيار قبول بند موقّع عدّى كـ task عادي، لأن سطر الملخص كان بيقول "مفيش بند → change" بس → اتضاف "أو المعيار الموقّع هيتغيّر". واتصلّح كمان: lead لمنتج تاني في سطر "no project state" · "وصلنا فين" في جمل التشغيل · عرض الـ Gate "مرة في الجلسة" · الناقص في طلب التغيير بيتسأل في نداء واحد.
- **متجرّبش في P5:** الـ eval cases الأربعة ما اتشغّلوش (`claude plugin eval` محتاج مستخدم مش root وتكلفة)؛ الـ fixtures اتبنت واتقرت بالسكريبت بس. التوجيه بعد إصلاح الفجوة ما اتجرّبش تاني بـ agent. جلسة Claude Code حقيقية بالنسخة دي لسه.
- **طلبات جديدة من المالك (2026-12-29، لسه متصمّمتش):** (1) تطوير الـ Shared Memory والـ relay عشان يخدموا الكيت في كل خطوة والكونكتور يتناسب معاهم. (2) "وضع النوم": المالك يقول هنام، الكيت يجمع كل الأسئلة مرة واحدة، يشتغل لوحده، والصبح يدّي brief كامل ومؤشرات مراجعة على كل PR.
- 2026-12-29 المالك اختار "كمّل على نفس الـ branch" و "الاتنين في تصميم واحد" وسمّى ريبو السيرفر `Khaymah/shared-memory`. التصميم الموحّد (وضع النوم + الـ Project Hub) في `Plan/2026-12-29-night-run-and-project-hub-design.md`: مسودة للمراجعة، مفيش كود. السيرفر اتقرا عند `d039156`.
- 2026-12-29 المالك اختار "نفّذ N1 وضع النوم" و "جداول جديدة" و "draft PRs بس". **N1 اتنفّذ:** `hooks/kit_night.py` + `skills/kit-night/` + 5 تسجيلات hooks (guard على Bash و `AskUserQuestion` وأدوات الريبو · Stop · UserPromptSubmit) + سطر `Night:` في ملخص الجلسة + مفتاح `night_run`. مراجعة `code-reviewer` بسياق نضيف طلّعت 5 blockers و 10 ملاحظات (تعليق أو redirection بيخدع الـ guard · worktree بيطفّيه · console مش UTF-8 · أدوات auto-merge · `save` بعد جهاز تاني · أمر ماتقفلش بيمسك المشروع للأبد) واتصلّحوا كلهم باختبار لكل واحدة: 29 اختبار، و 32 ملف اختبار للـ hooks من غير فشل، و `verify-hooks` 86/0.
- **متجرّبش في N1:** جلسة Claude Code حقيقية بتشغّل الـ hooks دي (رفض `AskUserQuestion` والـ Stop block على الطبيعة) · ليلة كاملة من أولها لآخرها · التنبيهات المجدولة `[night-wake]` · Windows · مفيش eval cases للـ skill · الإصلاحات اللي بعد المراجعة ما اتراجعتش تاني بسياق نضيف.
- **الـ hub (السيرفر):** التصميم نسخة 2 في نفس الملف (الأقسام 5 لـ 11): جداول جديدة، الـ profile على السيرفر بسلسلة "السيرفر ← المحلي ← ارفعه"، حلقة التعلّم، 15 مشكلة في الـ relay بحلولها، الـ dashboard بـ `ops-dashboard-ui`، 6 أدوات للكونكتور. **مفيش كود سيرفر** لحد موافقة المالك، والجلسة معاها قراءة بس على `Khaymah/shared-memory`.
- 2026-12-29 المالك اختار "ابدأ S1 في السيرفر" · `kit:read + kit:write` · "وسّع الـ claim token" · الـ dashboard "بعد الـ API". خطة S1 وجدول الـ scope و ADR-0001 في ريبو `Khaymah/shared-memory` على branch `feat/kit-hub-foundation` (`Plan/2026-12-29-kit-hub-s1-plan.md`): 4 شرايح (S1a profile + صلاحيات · S1b دروس وأحداث · S1c مشاريع وليالي · S1d نقل وملخص). الـ baseline على `main` السيرفر: migrations و typecheck و 79 اختبار و 3 e2e كلهم عدّوا. **مفيش كود سيرفر لسه:** مستني موافقة المالك على جدول الـ scope.
