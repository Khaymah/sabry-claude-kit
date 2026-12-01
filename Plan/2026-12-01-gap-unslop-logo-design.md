# مقارنة الكيت بـ unslop و logo-design-skill

## 1) unslop (heydamir/unslop · CC BY 4.0)

| البند | unslop | الكيت عندك |
|---|---|---|
| تعريف الـ "AI slop" | `signs.md`: كتالوج علامات محددة (gradients، glow، emoji labels، copy صريخ، spacing عشوائي…) | سطر واحد في `agents/ui-ux.md:18`: "AI slop design is strictly forbidden" من غير تعريف |
| Direction | 5 سطور مشتقة من المنتج (Product · Character · World · Moments · Signature)، وممنوع "clean/modern/sleek" | مفيش. `aurora-dark-ui` مفروض default على كل مشروع |
| Triage | Heavy / Light (polish mode) / No slop: ميغيّرش شاشة كويسة | مفيش، الـ review بيطلع findings بس |
| Passes مرتبة | 9 passes: Spacing → Color → Icons → Copy → Type → Layout → Details → Visuals → Motion، بقيم دقيقة في `tokens.md` | Review بيغطي RTL · 4 states · a11y · breakpoints: correctness مش craft |
| Visual check | يعمل render للشاشة ويقارن (حد أقصى 3 مرات) | `ui-ux` مفيهوش أي أداة render |
| Live URL | `snapshot.mjs` بيحفظ الصفحة + screenshot بـ Playwright | مفيش |
| RTL | `rtl.md` منفصل، وقواعده تكسب | موجود وأقوى (`Playbooks/frontend/rtl-i18n.md`) |
| Story video | `story.mjs`: الشاشة بتتحوّل قدامك + redlines | `brag-slim` قريب بس مش before→after |
| Copy rules | no hype words، no `!`، sentence case، tabular-nums، أرقام mock واقعية | جزئياً في `ux-copy` (plugin خارجي) |
| Tests/examples | tests للـ scripts + 3 أمثلة HTML vibecoded | مفيش examples للـ UI |

**السبب الجذري:** الـ `ui-ux` agent عندك reviewer لـ correctness (a11y/RTL/states) وممنوع يكتب كود، وunslop مصمم كـ designer بيعدّل الشاشة نفسها بـ taste مقنّن. والـ default على `aurora-dark-ui` عكس فلسفة unslop (كل منتج له direction خاص).

## 2) logo-design-skill (kaankiziltug · MIT، والـ library trademarks)

| البند | logo-design | الكيت |
|---|---|---|
| Brand identity / logo | Discovery brief → word map → mark types → 3 concepts SVG → checkpoint → kit | **مفيش خالص** |
| أدوات deterministic | `svg_audit.py` · `preview_sheet.py` (16px test، one-colour، squint، shelf test) · `export_variants.py` (favicon + webmanifest) · `presentation_board.py` | مفيش |
| Reference library | 1,432 logo SVG مصنّفة (14MB) للبحث في conventions الفئة | مفيش |
| Checkpoint | يقف بعد الـ concepts ويستنى اختيار قبل الـ kit | نفس الفلسفة عندك (AskUserQuestion) |
| Critique/Redesign modes | موجودة | مفيش |

## 3) دروس structural للكيت كله

1. **Scripts بدل prose:** skills الكيت أغلبها تعليمات. الاتنين بيعتمدوا على tools بتقيس (audit، render، snapshot).
2. **"Look at your work":** render + فتح الصورة قبل التسليم. مش موجود في أي role عندك.
3. **Mode table في أول الـ SKILL.md** (Design/Critique/Redesign/System/Assets).
4. **Examples قبل/بعد** كـ evals بصرية.

## التوصية

- ركّب الاتنين **كـ plugins من الـ marketplace**، ومتعملش vendoring جوه الكيت (اللايبراري 14MB trademarks، وunslop بيتحدّث).
- تعديل صغير في الكيت:
  1. `agents/ui-ux.md`: بدّل سطر "AI slop forbidden" بـ "شغّل audit من `unslop` signs" + خطوة render.
  2. `aurora-dark-ui` يبقى opt-in لما المشروع يسمّيه، مش default.
  3. `Roles/UI-UX.md` + `agents/ui-ux.md` يوجّهوا logo/favicon/brand لـ `logo-design` (routes.json للـ playbooks بس، فمش مكانه).
- **Business angle:** logo + unslop = productized service ("UI polish خلال 3 أيام" زي ما Damir بيبيع). ده upsell على مشاريعك بدل إضافة مشروع صغير جديد.
