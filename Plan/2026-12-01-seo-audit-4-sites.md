# SEO audit: 4 مواقع (2026-12-01)

الأداة: `skills/project-audit/scripts/seo-check.mjs`، على HTML السيرفر من غير JS. Core Web Vitals مش متقاسة.

## الترتيب حسب الخطورة

| الموقع | الحكم | أخطر مشكلة |
|---|---|---|
| bunxray.com | 🔴 مش هيتعمله index فعلياً | Vite SPA: صفر نص في الـ HTML، ومفيش robots ولا sitemap حقيقيين |
| stp.futuresolutionsdev.com (AqarSense) | 🟠 النسخة الإنجليزي هتختفي | canonical بتاع `/en` و`/ar` بيشاور على `/` اللي بيعمل redirect لـ `/ar` |
| dawwar.futuresolutionsdev.com | 🟢 كويس | title الإنجليزي 73 حرف (هيتقص في جوجل) |
| futuresolutionsdev.com | 🟢 كويس جداً | `/` بيعرض محتوى وcanonical بتاعه `/en`، الأفضل يبقى redirect 301 |

## bunxray.com: 🔴
| المشكلة | الأثر | الحل |
|---|---|---|
| المحتوى بيتعمل render بالـ JS بس (0 حرف في الـ HTML)، ومفيش `h1` | جوجل والـ previews شايفين صفحة فاضية | الـ landing تبقى Next.js SSG، أو prerender للصفحات العامة. الـ app نفسه يفضل SPA |
| `/robots.txt` و`/sitemap.xml` بيرجعوا `index.html` (SPA fallback) | مفيش sitemap، وجوجل بيلاقي HTML بدل robots | ملفات static حقيقية قبل الـ fallback في Nginx |
| مفيش canonical | duplicates مع query params (invite tokens) | `<link rel="canonical" href="https://bunxray.com/">` |
| title "BunXRay" بس (7 حروف)، وdescription 209 حرف | CTR ضعيف ونص متقصوص | title: `BunXRay — AI security testing you can watch live`، وdescription ≤160 |
| مفيش JSON-LD | مفيش rich result | `SoftwareApplication` + `Organization` |
| `og.svg` | WhatsApp وLinkedIn مابيعرضوش SVG | PNG مقاس 1200×630 |

> ده **الـ SaaS بتاعك**. SEO هنا = acquisition مجاني. أعلى أولوية في القايمة.

## stp.futuresolutionsdev.com (AqarSense): 🟠
| المشكلة | الأثر | الحل |
|---|---|---|
| canonical بتاع `/en` و`/ar` = `https://stp.futuresolutionsdev.com` (اللي بيعمل 307 لـ `/ar`) | جوجل يدمج الإنجليزي في العربي، والـ canonical بيشاور على redirect | كل لغة canonical لنفسها: `/en` لـ `/en` و`/ar` لـ `/ar` |
| مفيش `hreflang` | مفيش ربط بين اللغتين | alternates `ar` و`en` و`x-default` |
| `robots.txt` و`sitemap.xml` بيرجعوا 404 | اكتشاف الصفحات أبطأ | `app/robots.ts` + `app/sitemap.ts` |
| title "AqarSense" بس، وdescription 333 حرف | CTR ضعيف | title وصفي ≤60، وdescription ≤160 لكل لغة |
| `/` بيعمل 307 (مؤقت) | الـ link equity مش بيتنقل كويس | 308/301، أو landing للغة حسب الـ header مع `x-default` |
| مفيش JSON-LD | — | `Organization` + `SoftwareApplication`/`RealEstateAgent` حسب المنتج |

## dawwar.futuresolutionsdev.com: 🟢
- عدّى كل الـ checks: SSR، canonical، hreflang، JSON-LD (Bakery + ItemList)، sitemap، alt على 34 صورة.
- تحسين: title الإنجليزي 73 حرف، يتقصّر لـ ≤60.

## futuresolutionsdev.com: 🟢
- `/en` و`/ar/services` عدّوا كل حاجة، والـ sitemap فيه 62 URL.
- تحسين: `/` بيرجّع 200 بمحتوى وcanonical لـ `/en`. الأنضف 301 لـ `/en`، أو حسب اللغة مع `x-default`.

## الملاحظة اللي بتتكرر
الصفحات اللي اتبنت Next.js SSR (dawwar وfuturesolutions) نضيفة. اللي اتبنت SPA أو من غير flag (bunxray وstp) هي اللي فيها المشاكل. ده بالظبط اللي الـ `seo: required` flag في PR #8 بيمنعه.
