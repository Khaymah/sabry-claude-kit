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
- [ ] وصف كل agent يبقى في حدود 200 حرف: الوظيفة والـ keywords بس. من 8.8K لحوالي 4K.
- [ ] وصف كل skill في حدود 250 حرف. من 5.5K لحوالي 3K.
- [ ] القواعد اللي بتتحقن أول الجلسة: أشيل التكرار والأمثلة اللي الموديل مش محتاجها. من 14.3K لحوالي 9K.
- [ ] اختبار: الـ evals بتوع الـ routing وتشغيل الـ skills يفضلوا عادّيين.

## المرحلة 2: injection أذكى للـ playbooks
- [ ] حد أقصى للحجم: 4K حرف لكل طلب بدل 8.3K. الأولوية لجدول الـ edge cases والـ Decision.
- [ ] الـ playbook اللي اتحقن قبل كده في نفس الجلسة يتذكر بالاسم بس (موجودة)، ونشدّها بعد الـ compaction.
- [ ] نجرّب الـ lean mode مع Sonnet كمان على x03. لو الجودة ما نزلتش، يبقى default.

## المرحلة 3: Stop block واحد
- [ ] `verify-reminder` و `playbook-route --stop` يتجمعوا في block واحد لكل طلب، بدل اتنين ممكن ييجوا ورا بعض.
- [ ] Stop block للـ edge cases يحصل بس لو مفيش test اتكتب أو اتعدّل في الطلب ده.
- [ ] مع Opus: نمنع الإنهاء بس لو الكود ما اتفحصش، والـ edge cases تبقى ملاحظة من غير block.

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
- [ ] قياس صغير بعد المراحل 1–3 (Sonnet و Opus × 3 على x01–x03، حوالي $100) للتكلفة.
- [ ] قياس نهائي: 4 إعدادات × 5 runs على x01–x06، حوالي $700.
- [ ] شرط النجاح: أهداف التكلفة فوق، والجودة ما تنزلش، ومكسب واضح على x04–x06.

## الترتيب
1، 2، 3 الأول (رخيصة، وبتأثر على كل جلسة)، بعدها قياس التكلفة. بعدها 4 على دفعات، وكل دفعة بمراجعة. وفي الآخر 5.
