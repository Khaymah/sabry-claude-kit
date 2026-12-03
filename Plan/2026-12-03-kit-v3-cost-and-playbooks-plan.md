# خطة v3: تكلفة طبيعية + توسيع كبير للـ Playbooks

## نقطة البداية (60 run، جلسات x01–x03)

| الإعداد | الطلبات اللي عدّت | تكلفة الجلسة | الزيادة عن نفس الموديل من غير كيت |
|---|---|---|---|
| Sonnet بالكيت | 92.9% | $3.45 | +47% |
| Opus بالكيت | 98.6% | $8.02 | +12% |

الزيادة جاية من مصدرين:

| المصدر | الحجم |
|---|---|
| context زيادة في كل call | 10–14K token: القواعد 14.3K حرف، والـ playbooks 8.3K، ووصف الـ agents 8.8K، ووصف الـ skills 5.5K |
| منع الإنهاء (Stop block) | 0.7 مرة لكل طلب، وكل مرة بتزوّد 2–3 calls بالـ context كله |

## الأهداف

- Opus بالكيت: الزيادة 5% أو أقل، والجودة ≥ 98.6%.
- Sonnet بالكيت: الزيادة 20% أو أقل، والجودة ≥ 92.9%. جزء من الزيادة الحالية هو اللي جايب الجودة (اختبارات أكتر)، فمش هنشيله.

## المرحلة 1: تقليل الـ context الثابت
- [x] وصف كل agent بقى 250 حرف بالكتير، بالوظيفة والـ keywords. نزل من 8.4K لـ 5.3K.
- [ ] ~~وصف الـ skills~~: اتلغى. اختبارات تشغيل الـ skills بتعتمد عليه، والتوفير صغير لأنه بيتقرا من الـ cache.
- [ ] ~~القواعد اللي بتتحقن أول الجلسة~~: متأجّل. بتتقرا من الـ cache، والتغيير فيها خطر على السلوك (اللغة، الأسئلة).
- [ ] اختبار: الـ evals بتوع الـ routing وتشغيل الـ skills يفضلوا عادّيين.

## المرحلة 2: injection أذكى للـ playbooks
- [x] حد أقصى للحجم: 4K حرف لكل الطلب. الـ Decision والـ edge cases الأول، وبعدها القواعد لو فيه مكان. Sonnet بقى بيشوف الـ edge cases مع الطلب نفسه.
- [ ] الـ playbook اللي اتحقن قبل كده في نفس الجلسة يتذكر بالاسم بس (موجودة)، ونشدّها بعد الـ compaction.
- [ ] نجرّب الـ lean mode مع Sonnet كمان على x03. لو الجودة ما نزلتش، يبقى default.

## المرحلة 3: Stop block واحد
- [x] `verify-reminder` و `playbook-route --stop` بقوا block واحد عن طريق `stop-reminders`.
- [x] Stop block للـ edge cases بيحصل بس لو مفيش test اتكتب في الطلب ده، والرد المطلوب 3 سطور بالكتير بدل سطر لكل case.
- [ ] ~~مع Opus: من غير block للـ edge cases~~: الشرط اللي فوق بيغطيه. هنشوف أرقام القياس.

## المرحلة 4: توسيع الـ Playbooks (من 122 لحوالي 250)
كل playbook جديد بنفس القالب، ومعاه keywords متجرّبة في `routes.json`. ومراجعتين مستقلتين لكل دفعة زي المرة اللي فاتت.

| المجال | Playbooks جديدة |
|---|---|
| HR والمرتبات | payroll-runs، attendance-shifts، leave-balances، overtime، social-insurance-egypt، payslips |
| المحاسبة | general-ledger، chart-of-accounts، journal-entries، period-close، multi-currency، fx-revaluation، e-invoice-egypt-eta، e-receipt-egypt |
| عيادات ومستشفيات | appointments-clinic، patient-records-privacy، prescriptions، insurance-claims، lab-results |
| تعليم | courses-enrollment، grading، attendance-school، fees-installments، exams-timed |
| عقارات | units-inventory، installments-real-estate، contracts، maintenance-requests |
| مطاعم وPOS | pos-orders، kitchen-display، table-reservations، menu-modifiers، shifts-cash-drawer، offline-pos |
| لوجستيات | delivery-assignment، tracking-status، proof-of-delivery، routes-zones، cod-settlement |
| Marketplaces | multi-vendor-orders، commissions، vendor-payouts، reviews-ratings، disputes |
| CRM والمبيعات | leads-pipeline، quotes-approvals، follow-ups، sales-targets |
| SaaS | plans-limits، usage-metering، feature-flags، admin-console، audit-trail-ui، onboarding |
| تقارير وBI | report-definitions، scheduled-reports، dashboards-kpis، exports-large |
| Backend إضافي | workflows-approvals، state-machines-generic، bulk-operations، background-jobs-retries، webhooks-outgoing، api-keys، rate-plans |
| Mobile | offline-sync، push-deep-links، app-versions-force-update |

- [ ] أبني الجلسات اللي هنقيس عليها **قبل** ما أكتب الـ playbooks، وواحد ما شافش الكيت هو اللي يبنيها: x04 مرتبات وحضور، x05 محاسبة وفاتورة إلكترونية، x06 POS مطعم. كده نقدر نقيس فعلاً هل الـ playbooks الجديدة بتفيد.
- [ ] الـ routing: نتأكد إن الطلبات العادية ما بيتحقنلهاش أي playbook غلط، بـ 50 طلب ما ليهوش علاقة.

## المرحلة 5: القياس
- [x] قياس صغير بعد المراحل 1–3 (× 3 على x01–x03، النتيجة على 9 runs لكل إعداد):
  - Opus بالكيت: $7.10 والجودة 97.6%. ده أرخص من Opus من غير كيت ($7.15).
  - Sonnet بالكيت: $2.91 والجودة 91.7%.
  - Sonnet مع الـ lean mode: $2.97 والجودة 96.4%.
  - القرار: الـ lean mode بقى الـ default لكل الموديلات.
- [ ] قياس نهائي: 4 إعدادات × 5 runs على x01–x06، حوالي $700. شغال في `/home/user/bench2/final-v3`، ونسخة الكيت `/home/user/kit-v3-final` (commit `d2920ac`). لو الـ container اتعمل له restart: الاختبارات المخفية بتبقى متشالة في `/root/.bench2-sealed`، ولازم ترجع لمكانها الأول، وبعدها نشغّل نفس الأمر وهو بيكمّل من مكانه.
- [ ] شرط النجاح: أهداف التكلفة فوق، والجودة ما تنزلش، ومكسب واضح على x04–x06.

## الترتيب
1، 2، 3 الأول (رخيصة، وبتأثر على كل جلسة)، بعدها قياس التكلفة. بعدها 4 على دفعات، وكل دفعة بمراجعة. وفي الآخر 5.

## اللي حصل (2026-12-03)
- **التكلفة الزيادة اتقاست:** output +4K لكل طلب، وcache read +272K، وcache write +12K. المصدر الأكبر كان الـ Stop block بتاع الـ playbooks (191 مرة في 30 run بالكيت)، والرد الطويل اللي بيطلبه (سطر لكل case).
- **المراحل 1–3 اتنفّذت** على فرع `feat/kit-v3`. الاختبارات كلها عدّت (236).
- **قياس التكلفة شغال:** Sonnet، و Sonnet مع الـ lean mode، و Opus، × 3 على x01–x03.
- **الجلسات x04–x06 بتتبني** في الخلفية، واللي بيبنيها ما شافش الكيت.
- **8 agents بيكتبوا حوالي 130 playbook** في 13 مجال.

## تحديث: 129 playbook اتكتبوا واتراجعوا
- **129 playbook جديد**، فبقى المجموع 252. اتراجعوا مرتين، كل مرة بمراجع مستقل، واتصلّح فيهم حوالي 190 ملف. أهم الأخطاء اللي اتصلّحت:
  - فلتر الـ tenant كان ناقص في UPDATEs.
  - Drizzle كان بيتعامل غلط مع الـ arrays.
  - `singletonKey` في pg-boss مبيمنعش التكرار من غير queue policy.
  - المعدلات المصرية كانت مكتوبة كأنها حقايق ثابتة.
- **الـ routing:** اتضاف 129 route، واتشالت 17 كلمة عامة. 54 طلب مالهمش علاقة ما اتحقنلهمش أي playbook.
- **الجلسات x04 وx05 وx06 اتأكدت بشكل مستقل:** broken 0، وfixed وalt كاملين (31 و30 و35 اختبار).

## المرحلة 4ب (v3.1): توسيع تاني بتركيز على الأداء والأمان (طلب المالك)
- [x] 118 playbook جديد اتكتبوا واتعمل لهم commit (المجموع بقى 371). كانوا مخططين حوالي 120 في 9 مجالات: security، وperformance، وAPI، وfrontend، وdevops/practices، وAI، وcommerce/inventory، وfintech/payments/booking، وmessaging وغيرها. كل ملف لازم يبقى فيه حالة هجوم وحالة حجم بأرقام حقيقية.
- [x] audit للـ 252 الموجودين على الثغرات والأداء بس (6 agents)، واتعمل commit.
- [x] routes وINDEX: اتشالت 49 كلمة عامة أو متكررة، وكل زوج ملفات متداخل اتقسّم بالـ keywords. اختبار الدقة بقى بـ 91 طلب مالوش علاقة، والدفعة الجديدة ما ضافتش أي تطابق غلط.
- [x] مراجعتين مستقلتين للدفعة الجديدة (9 مراجعين في كل جولة)، ومعاهم 3 مرات تصليح على الملفات القديمة، وفي الآخر مرور واحد على الكيت كله عشان كل الملفات تمشي على نفس القرارات:
  - `Outbox` فيه `Topic` و`DedupeKey`.
  - النص الطويل بيرجّع `400`، و`413` للـ body لو عدّى الحد بس.
  - مفاتيح الـ webhooks فيها `ConnectionId`.
  - دالة واحدة لتطبيع النص العربي (`NameKeyV2`).
  - يوزر `deploy` من غير sudo كامل.
  - مفيش ولا link مكسور.
- [ ] بعدها القياس النهائي على x01–x06 بنسخة الكيت الكاملة.
