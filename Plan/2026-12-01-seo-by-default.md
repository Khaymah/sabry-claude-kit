# SEO by default للمشاريع اللي محتاجاه

## التشخيص: الكيت عنده SEO، بس reactive

| الموجود | المشكلة |
|---|---|
| `agents/seo-content.md` + `Roles/SEO-Content.md` | بيشتغل بس لما حد يكتب "SEO". محدش بيطلبه أثناء بناء الـ feature |
| `Stacks/NextJS.md:240` | snippet لـ `metadata` بس. مفيش canonical، OG image، ولا اختبار إن المحتوى موجود في الـ HTML من غير JS |
| `Playbooks/` | مفيش playbook SEO خالص، و`routes.json` مافيهوش كلمات زي landing/صفحة عامة/blog |
| `Reference/definition-of-done.md` | مفيش صف "Public page"، فالصفحة العامة بتتقفل "done" من غير metadata |
| قرار الـ stack | "يحتاج SEO → Next.js" مكتوبة في البروفايل بس، ومحدش بيسأل السؤال في الـ kickoff، فممكن مشروع public يتعمل Vite SPA |
| `project-audit` | مافيهوش محور SEO |

**الجذر:** مفيش حد في أي مرحلة (kickoff، build، done، audit) بيسأل "الصفحة دي public وبتتعمل لها index؟".

## الحل: flag على مستوى المشروع + 4 gates

### 1) Flag في المشروع
سطر في `CLAUDE.md` بتاع المشروع: `seo: required | none`.
- `project-brief.py` يقراه ويحقنه في الـ brief.
- لو مش موجود والمشروع فيه علامات public (Next.js، `sitemap`، routes زي `/blog`، `/products`، `[slug]`) → الـ brief يقول "SEO غير محدد، اسأل".
- Dashboards وinternal tools = `none` ومحدش يتعب فيها.

### 2) Gate الـ Kickoff
`architecture-decision` يسأل: "في صفحات public محتاجة index؟" → نعم = SSR/SSG (Next.js)، ويتكتب الـ flag.

### 3) Gate الـ Build
Playbook جديد `Playbooks/frontend/seo-technical.md`، ويدخل في `routes.json`:
- المحتوى موجود في الـ HTML الأولي (SSR/SSG)، مش بعد fetch على الـ client
- `title` + `description` لكل صفحة، و`canonical`، وOG image
- `sitemap.ts` dynamic + `robots.ts` + `noindex` للـ admin/staging
- JSON-LD مطابق للي على الصفحة (Product · Organization · BreadcrumbList · FAQ)
- `hreflang` ar↔en + `lang`/`dir` صح + slugs عربي مقبولة
- Core Web Vitals (LCP/CLS/INP) + صور `next/image` بـ `alt`
- `frontend-developer` و`senior-engineer` يطبّقوه لما يكون `seo: required` والـ route public.

### 4) Gate الـ Done
صف جديد في `definition-of-done.md` اسمه **Public page**: metadata + canonical + موجود في الـ sitemap + المحتوى في HTML من غير JS + JSON-LD valid.

### 5) Gate الـ Verify (script بيقيس، نفس درس unslop)
`scripts/seo-check.mjs <url>`: بـ Playwright، JS مقفول، يطلع جدول: title/description/canonical/h1/JSON-LD/hreflang/robots/status. يشتغل في `project-audit` (محور SEO جديد) وقبل "done" للصفحات العامة.

## ترتيب التنفيذ

| # | البند | الحجم |
|---|---|---|
| 1 | Playbook + routes.json + صف DoD | صغير، ويجيب أعلى أثر |
| 2 | Flag في project-brief.py + test | صغير |
| 3 | `seo-check.mjs` + محور في project-audit | متوسط |
| 4 | سؤال الـ kickoff في architecture-decision | صغير |

## Business angle
SEO على مشاريع العملاء اللي اتسلّمت = **retainer شهري** (audit + fixes + content) بدل صيانة خفيفة ببلاش. ده recurring revenue مباشر.
