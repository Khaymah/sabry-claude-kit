# ADR-0001: نسخة العميل PDF تطلع من renderer صغير للـ Markdown فوق Chrome بتاع الـ quote

- **Status:** Accepted
- **Date:** 2026-12-29
- **Deciders:** المالك ("كمّل P4 على نفس الـ branch")
- **Project:** sabry-kit (في `Plan/ADR/` لأن `Decisions/` متجاهَل في ريبو الكيت)
- **Tags:** rendering, pdf, kit-project, dependencies

## Context

مستندات المشروع (`Plan/Project/*.md`) بتتكتب Markdown من قوالب الكيت. تلاتة منها بيروحوا للعميل عشان يوقّع: الـ scope والمتطلبات، قبول الـ UAT، ومحضر التسليم. المطلوب نسخة PDF منهم بشكل ثابت.

- القيود: Python stdlib بس، من غير dependency جديد · عربي RTL مع مصطلحات إنجليزي في نفس السطر · لازم يشتغل على Windows بتاع المالك وعلى جلسات Linux السحابية · شكل عرض السعر الحالي مايتغيّرش.
- المعطيات: الـ Markdown المستخدم معروف ومحدود (عناوين، نقط، قوائم مرقّمة، جداول، `code`)، لأن المستندات طالعة من قوالبنا. `skills/quote/render.py` عنده بالفعل البحث عن Chrome، الطباعة لـ PDF، الخطوط العربي والـ stylesheet.

## Decision

renderer جديد صغير `skills/kit-project/render.py` بيحوّل الجزء المعروف من الـ Markdown لـ HTML، وبيستورد من `skills/quote/render.py` البحث عن Chrome والطباعة والخطوط والـ stylesheet والهويات. ملفات الـ quote ماتتلمسش.

## Considered Options

### Option 1: وضع Markdown جوه `skills/quote/render.py`
- **Pros:** ملف واحد، مفيش import بين skills.
- **Cons:** الملف ده شغلته "JSON فيه أرقام بتتحسب → layout ثابت"؛ إضافة parser لمستند حر بتخلط مسؤوليتين في 538 سطر وبتعرّض عرض السعر لـ regression.

### Option 2: renderer صغير بيستورد من الـ quote ← المختار
- **Pros:** الـ quote زي ما هو · مفيش dependency · نفس شكل مستندات العميل كلها (نفس الخطوط والألوان) · حوالي 200 سطر.
- **Cons:** `kit-project` بقى معتمد على ملفات `quote` (import بالمسار) · subset مش Markdown كامل.

### Option 3: من غير renderer، الـ agent يستخدم أدوات PDF عامة
- **Pros:** صفر كود.
- **Cons:** الشكل بيتغيّر كل مرة · أدوات زي reportlab بتبوّظ العربي (shaping و bidi) · مش موجودة في كل بيئة.

### Option 4: pandoc أو WeasyPrint أو wkhtmltopdf
- **Pros:** Markdown كامل.
- **Cons:** binary جديد يتسطّب على Windows وعلى كل جلسة سحابية · pandoc محتاج LaTeX للـ PDF والعربي فيه متعب · Chrome مطلوب أصلاً للـ quote.

## Rationale

المحاور الحاملة: **Maintainability** (مسؤولية واحدة لكل ملف، والـ quote مايتلمسش)، **Reliability** (Chrome هو اللي بيرسم العربي صح، ومتجرّب في الـ quote على البيئتين)، **Security** (كل النص بيتعمله escape قبل ما يبقى HTML، المستند اللي فيه `TBD` مابيطلعش إلا خانات قسم التوقيع، وملف قديم أو symlink في مكان الناتج بيتمسح قبل الكتابة)، **Cost** (وقت المالك: صفر تسطيب). بنتنازل عن Markdown كامل مقابل صفر dependencies، لأن المستندات طالعة من قوالبنا.

المحاور المتسابة: Scalability و Availability (أداة محلية لمستخدم واحد) · Observability (الأمر بيطبع نتيجته) · Performance (مستند واحد في ثواني). مفيش public surface: ده PDF مش صفحة ويب (`seo: none`).

## Consequences

### Positive
- ✅ مستندات العميل كلها بنفس هوية عرض السعر.
- ✅ مفيش تسطيب جديد على أي جهاز.

### Negative (Trade-offs المقبولة)
- ⚠️ تغيير في `quote.css` أو في دوال الطباعة بيأثر على المستندات: اختبار `test_project_pdf.py` بيمسك الأسماء اللي بنعتمد عليها.
- ⚠️ Markdown بره الـ subset (صور، HTML، قوائم متداخلة لأكتر من مستوى) بيطلع نص عادي.

### Risks
- 🚨 جهاز من غير Chrome أو Edge: الأمر بيطلّع الـ HTML وبيقول يتطبع منين، زي الـ quote.

## Validation Plan

- **Metric 1:** أول 3 مستندات حقيقية لعميل تطلع من غير تعديل يدوي في الـ PDF.
- **Review date:** 2027-03-29

## References

- `Plan/2026-12-29-project-spine-design.md` (قسم P4)
- `skills/quote/render.py`
