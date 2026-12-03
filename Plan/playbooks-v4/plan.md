# خطة: توسيع الـ Playbooks لـ 3 أضعاف (v4)

**الهدف:** من 371 playbook لحوالي 1,150، بنفس مستوى v3.1 (أفضل أداء، من غير ثغرات).
**الـ branch:** `feat/playbooks-v4` (طالع من `feat/kit-v3` عند `d2920ac`).

## القياس
- القياس الكبير (120 run) اتوقف عمدًا عند 62 run بطلب المالك. النتايج الخام على الـ `bench` branch في `benchmark/v2/results/final-v3`.
- النتيجة الجزئية (kit `d2920ac`، 15–16 run لكل إعداد):

| الإعداد | الطلبات اللي عدّت | الاختبارات | تكلفة الجلسة |
|---|---|---|---|
| Opus بالكيت | 91.9% | 96.5% | $7.66 |
| Opus من غير كيت | 91.2% | 96.9% | $7.78 |
| Sonnet بالكيت | 93.7% | 97.3% | $3.27 |
| Sonnet من غير كيت | 75.3% | 89.1% | $2.52 |

- دلوقتي: قياسات صغيرة بس (routing precision، وجلسة أو اتنين عند الحاجة). القياس الكبير في آخر الشغل كله.

## المراحل
- [x] 1. الكتابة: 52 مجموعة في `v4-groups.txt` (حوالي 840 موضوع)، كل مجموعة writer مستقل، موجات من 9. الـ brief: `playbook-brief-v4.md`.
- [x] 2. بعد كل موجة: فحص آلي (القالب، الطول، الروابط)، دمج الـ routes والـ INDEX، commit و push.
- [ ] 3. مراجعة مستقلة لكل مجموعة (reviewer غير الكاتب) بـ `review-brief-v31.md` + قرارات الـ cross-kit. (51 من 52 مرفوعة؛ `crm-sup` لسه شغالة)
- [ ] 4. مراجعة اتساق على مستوى الكيت كله + `precision.py` على كل الـ routes.
- [ ] 5. قياس صغير، بعدها PR.
- [ ] 6. القياس الكبير النهائي، والـ release.

## الموجات
- [x] موجة 1: api, data1, data2, auth, reliab, workfl, report, arch, sec1
- [x] موجة 2: sec2, perf1, perf2, test, obsrel, devops1, devops2, fe1, fe2
- [x] موجة 3: fe3, fe4, mob1, mob2, ai1, ai2, pract, integ1, integ2
- [x] موجة 4: acct, hr, comm1, comm2, inv, pharm-health, edu, realest-constr, manuf
- [x] موجة 5: hotel-travel, member-field, auto-insur, logi, market, fin1, bill-pay, saas, crm-sup
- [x] موجة 6: content, msg-growth, egypt-mena, proj-misc, book-rest, util-iot, npo-legal-agri
