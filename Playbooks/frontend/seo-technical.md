# Technical SEO for public pages

- **Situation:** a page anyone can reach without logging in and that should show up in Google: landing, product, category, blog post, pricing, docs, a store or a booking page. Also "مش ظاهر في جوجل", "سيو", sitemap, meta tags, sharing preview on WhatsApp or LinkedIn.
- **Skip when:** the project declares `seo: none` (dashboard, admin, internal tool, app behind login), or the page is behind auth. Those pages get `noindex` and nothing else.
- **Decision:** public pages render their content on the server (SSG or SSR, Next.js App Router), each with its own title, description, canonical and social preview, listed in a generated sitemap, with structured data that matches what is on the page. A public page is done only after `skills/project-audit/scripts/seo-check.mjs` passes on it. Content strategy and copy belong to the `seo-content` agent; this playbook is the plumbing.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any public page, even one landing page |
| Standard | A site with many public pages: catalog, blog, listings, Arabic and English |
| Advanced | Thousands of generated pages, faceted filters, frequent content changes, several countries |

## Rules

### Minimum — always, never cut

- The main content and the `h1` are in the HTML the server sends. A page whose text only appears after a client `fetch` is invisible to most crawlers and to every link preview. Vite SPA is not acceptable for public pages.
- One `<title>` (50 to 60 characters, product or page first, brand last) and one `meta description` (120 to 160 characters) per page, written for that page. Never the same pair on two URLs.
- Exactly one `h1`, matching the page's purpose; headings in order.
- `<link rel="canonical">` with the absolute, final URL (https, chosen host, no tracking params, no trailing-slash mismatch).
- `<html lang>` and `dir` from the locale on the server render.
- `robots`: production allows crawling; staging, previews, admin, `/api`, checkout and account pages send `noindex` (header or meta) and are disallowed in `robots.txt`. Never ship the staging `noindex` to production.
- Real status codes: a missing product returns 404 (`notFound()`), a moved one 301 to the new URL. Never 200 with "not found" text. Draft, unpublished, deleted and other tenants' items are "missing" too: the public lookup filters by tenant and `Status = 'Published'` in the query, so a guessed slug never renders or previews a draft.
- Canonical, `og:url`, `hreflang` and sitemap URLs are built from one configured `SiteUrl`, never from the request's `Host` or `X-Forwarded-Host` header (a forged host poisons cached pages with links to the attacker's domain).
- The slug from the URL is bounded (for example 1 to 200 characters) before it reaches the database; a longer one is a 404 without a query.
- Every content image has a meaningful `alt`; decorative images have `alt=""`.

### Standard — adds

- `app/sitemap.ts` generated from the database (only indexable, canonical URLs, with `lastModified`), and `app/robots.ts` that links to it. Split into a sitemap index above 50,000 URLs; each chunk is a keyset query (`WHERE Id > $last ORDER BY Id LIMIT 50000`) selecting only `Slug` and `UpdatedAt`, served with `revalidate` so a crawler hitting `/sitemap.xml` never scans the table per request.
- `generateMetadata` and the page share one lookup wrapped in React `cache()`, so a render costs one query, not two; the lookup hits a unique index on `(TenantId, Slug)` (or `(Locale, Slug)`).
- Open Graph and Twitter tags on every public page: `og:title`, `og:description`, `og:url`, `og:image` (1200×630, absolute URL, under 300KB), `og:locale` (`ar_EG` / `en_US`). Test a link in WhatsApp before calling it done.
- JSON-LD that matches the visible page: `Organization` and `WebSite` on the home page, `Product` with `offers` (price, `priceCurrency: "EGP"`, availability) on product pages, `BreadcrumbList` on nested pages, `Article` on posts, `LocalBusiness` for a physical shop, `FAQPage` only when the Q&A is visible. No invented ratings or reviews.
- Arabic and English: one URL per language (`/ar/...`, `/en/...`), `hreflang` alternates both ways plus `x-default`, each language written for its searchers, not machine-translated. Arabic slugs are fine; keep them stable.
- URLs are lowercase, readable, hyphenated and permanent. Changing a slug means a 301 from the old one.
- Core Web Vitals on mobile: LCP under 2.5s, CLS under 0.1, INP under 200ms. `next/image` with width and height, the LCP image `priority`, fonts with `display: swap` and subset.
- Internal links: every indexable page is reachable through normal `<a href>` links from another page, not only from search or JS click handlers.

### Advanced — adds

- Faceted filters: only chosen combinations are indexable; the rest are `noindex, follow` with a canonical to the base category. Pagination pages are self-canonical.
- ISR or on-demand revalidation when content changes, so the sitemap and the page agree within minutes.
- Search Console verified per domain and per language, sitemaps submitted, coverage errors reviewed monthly (a retainer task).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Product deleted or out of stock for good | 404 or 301 to the category; removed from the sitemap |
| Same product reachable by two URLs (`?ref=`, category path) | Both carry the same canonical; only the canonical is in the sitemap |
| Staging domain indexed by mistake | `noindex` header on every staging response and HTTP auth; ask removal in Search Console |
| Arabic page shared on WhatsApp | Preview shows the Arabic title, description and the 1200×630 image |
| Data at 100×: 500,000 product pages | Sitemap index of chunked sitemaps generated from a cursor query, cached; pages statically generated on demand (ISR), not at build |
| Attacker: request with `Host: evil.example` or `X-Forwarded-Host` set | Canonical, OG and hreflang still point to `SiteUrl`; the CDN cache key never stores the forged host's links |
| Attacker: guesses the slug of a draft or another tenant's product | 404 from the filtered lookup; no title, price or image in the preview |
| Twice / parallel: two editors change the same slug | The last slug wins, a 301 exists from every earlier slug, no redirect chain longer than one hop |

## Example — Standard, Next.js App Router

```tsx
const GetPublishedProduct = cache(async (Slug: string, Locale: string) =>
  Slug.length > 200 ? null : GetProductBySlug(Slug, Locale, { Status: "Published" }))

export async function generateMetadata({ params }: { params: Promise<{ locale: string; slug: string }> }): Promise<Metadata> {
  const { locale, slug } = await params
  const Product = await GetPublishedProduct(slug, locale)
  if (!Product) notFound()
  const Url = `${SiteUrl}/${locale}/products/${Product.Slug}`
  return {
    title: `${Product.Name} | ${BrandName}`,
    description: Product.Summary,
    alternates: { canonical: Url, languages: { ar: `${SiteUrl}/ar/products/${Product.SlugAr}`, en: `${SiteUrl}/en/products/${Product.SlugEn}`, "x-default": `${SiteUrl}/ar/products/${Product.SlugAr}` } },
    openGraph: { title: Product.Name, description: Product.Summary, url: Url, images: [{ url: Product.OgImage, width: 1200, height: 630 }], locale: locale === "ar" ? "ar_EG" : "en_US", type: "website" },
  }
}

export function ProductJsonLd({ Product, Url }: { Product: ProductView; Url: string }) {
  const Data = { "@context": "https://schema.org", "@type": "Product", name: Product.Name, image: Product.Images, description: Product.Summary, sku: Product.Sku, offers: { "@type": "Offer", url: Url, price: (Product.PriceMinor / 100).toFixed(2), priceCurrency: "EGP", availability: Product.InStock ? "https://schema.org/InStock" : "https://schema.org/OutOfStock" } }
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(Data).replace(/</g, "\\u003c") }} />
}
```

`SiteUrl` comes from configuration; the page component calls the same `GetPublishedProduct`, which React dedupes within the request.

Other stacks: Astro and Nuxt render on the server by default, same rules. A Vite SPA that must rank moves its public pages to Next.js or prerenders them; there is no meta-tag fix for client-only content.

## Verify

- [ ] `[M]` `node <kit>/skills/project-audit/scripts/seo-check.mjs <url>` passes: title, description, one `h1`, canonical, `lang`, indexable, real text in the raw HTML.
- [ ] `[M]` Staging URL returns `noindex`; production does not.
- [ ] `[M]` A missing slug returns 404.
- [ ] `[S]` `seo-check.mjs` passes for one URL of each page type, and the URL is listed in `/sitemap.xml`.
- [ ] `[S]` JSON-LD validates in Google's Rich Results Test and matches the visible price and name.
- [ ] `[S]` PageSpeed Insights mobile: LCP, CLS and INP in the green for the home and one product page.
- [ ] `[A]` A filter combination outside the allowed list is `noindex` and canonicalises to its category.

## Pitfalls

- **Data fetched in `useEffect` on a public page** → empty HTML for crawlers and link previews → fetch in the Server Component.
- **`metadata` only in the root layout** → every page shares one title and description → `generateMetadata` per route.
- **Relative `og:image` or canonical** → previews break, canonical ignored → absolute URLs from one `SiteUrl` setting.
- **`noindex` added for staging and left in production** → the whole site drops out of Google → set robots from the environment and check it in `seo-check.mjs`.
- **JSON-LD built with string templates** → broken JSON or a `</script>` injection → `JSON.stringify` and escape `<`.
- **Absolute URLs from `headers().get("host")`** → host-header poisoning of cached pages → one configured `SiteUrl`.

## Related

`frontend/rtl-i18n.md` · `frontend/accessibility.md` · `Stacks/NextJS.md` §SEO · `agents/seo-content.md`
