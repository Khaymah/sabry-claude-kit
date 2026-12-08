# Programmatic SEO pages

- **Situation:** thousands of pages generated from data: "plumbers in Nasr City", "apartments for rent in Smouha", "best clinics in Mansoura", category × governorate, every branch, comparison pages; "Google indexed 300 of our 40,000 pages", "crawled - currently not indexed", pages with zero results, the same city spelled three ways, Arabic and English versions.
- **Skip when:** a few hand-written pages, or product and category pages that already exist one-to-one with records. The plumbing every public page needs (server rendering, metadata, canonical, sitemap chunks, JSON-LD, host safety): `frontend/seo-technical.md`; product feeds: `domains/commerce/product-feeds-seo.md`.
- **Decision:** each generated page is a `SeoPages` row for an allow-listed combination (never the full cross product), with a stable slug and a status computed by a quality-gate job from real data: `Indexable` above the type's threshold, `NoIndex` (still reachable, `noindex, follow`, out of the sitemap) below it, and `Gone` with `404`/`410` when the combination has no results; a combination whose results equal its parent's points its canonical to the parent. Pages render from the same data with ISR, sitemaps list only `Indexable` rows, and new page types are released in waves while indexing is watched. Thresholds, wave sizes and slug rules are defaults when the project has none; the owner's SEO plan and the `seo-content` agent's copy win. No empty pages answering `200`, real data on every indexable page and the `SiteUrl` from configuration are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One page type with a few hundred combinations |
| Standard | Several types, thousands of pages, Arabic and English, data that changes daily |
| Advanced | Hundreds of thousands of candidates, per-tenant sites on a platform, demand data choosing the combinations |

## Rules

### Minimum — always, never cut

- Combinations come from an allow-list (owner's list, or ones with search demand and enough data), stored as `SeoPages(TenantId, Locale, Type, Slug, KeyA, KeyB, Status, ItemsCount)`, unique on `(TenantId, Locale, Type, Slug)`. Never a route that renders any `/<service>/<city>` string it is given.
- An unknown slug is one indexed lookup and a `404`; it is never rendered as "no results" with `200` (a soft 404 that wastes crawl budget and gets the site flagged as thin).
- Each indexable page shows real data that differs per page (the listings, counts, price range in EGP from stored minor units, areas served), not only a sentence with the city name swapped; template text is fine next to the data, never instead of it.
- Status from the gate decides the response: `Indexable` → normal page in the sitemap; `NoIndex` → `noindex, follow`, not in the sitemap; `Gone` → `410` if the page was ever indexable, else `404`.
- Canonical, hreflang and sitemap URLs come from the configured `SiteUrl` of the tenant's site, never the request `Host` (`frontend/seo-technical.md`).

### Standard — adds

- Quality gate job (hourly or on data change) with hysteresis per type: becomes `Indexable` at ≥ 5 items, drops to `NoIndex` below 3, so a page does not flip daily; `ItemsCount` comes from one grouped query per type, never one query per page.
- Duplicate combinations: when a child's result set equals its parent's ("Nasr City" lists exactly the "Cairo" results), the child gets `CanonicalOf` the parent and `NoIndex` until it has its own results.
- Slugs: lowercase Latin with hyphens for English; Arabic pages use Arabic slugs folded with `NameKeyV2` and spaces turned to hyphens; spelling variants ("cairo", "القاهره", "al-qahira") are rows in `SeoRedirects` answering one-hop `301` to the canonical slug. A renamed slug adds a redirect and rewrites older redirects to the new target (no chains).
- `hreflang` pairs only between two `Indexable` rows of the same combination; a page that exists only in Arabic has no `en` alternate.
- Rendering: ISR (`revalidate`) for page types; the gate job triggers on-demand revalidation for pages whose status or count changed, in batches, never a full rebuild of every page.
- Sitemaps per page type, chunked at 50,000 URLs, `lastmod` = the page's last data change, not the deploy time.
- Hubs: each city and each service has a hub page linking to its indexable children; breadcrumbs on every page; no orphan pages.

### Advanced — adds

- Release new page types in waves (for example 2,000 pages a week) and watch Search Console coverage; if "crawled - not indexed" stays high, raise the threshold before releasing more.
- Demand data (keyword volumes) stored with the allow-list and refreshed quarterly; combinations without demand stay out.
- Per-tenant sites on a platform: each tenant's pages, sitemaps and redirects are separate rows under its `TenantId` and its own `SiteUrl`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Electricians in Shubra" has 0 providers | `Gone`: `404` (or `410` if it was ever indexable); removed from the sitemap; never a `200` empty page |
| It has 3 providers | `NoIndex`: page works for visitors, `noindex, follow`, not in the sitemap |
| It goes from 6 to 4 providers | Stays `Indexable` (drops only below 3); no daily flip |
| `/en/plumbers/Cairo`, `/ar/سباك/القاهرة` (canonical Arabic slug is the `NameKeyV2` fold `القاهره`) | One-hop `301` to the canonical slugs from `SeoRedirects` |
| "Nasr City" results are identical to "Cairo" results | Canonical to the Cairo page and `NoIndex` until it differs |
| Bot requests 50,000 random `/plumbers/<random>` URLs | Each is one unique-index lookup and a `404`; not rendered, not cached as `200`; rate limits apply per IP |
| A city slug is renamed | New `301` from the old slug; earlier redirects pointing at the old slug are updated to the new one |
| Arabic page indexable, English version has 2 items | No `hreflang` pair; the Arabic page stands alone until both are indexable |
| Tenant B's site requests a slug that only tenant A has | `404`; lookups carry B's `TenantId` and B's `SiteUrl` |
| Data at 100×: 1M possible combinations, 40,000 allow-listed | Only allow-listed rows exist; the gate counts with one grouped query per type over index `Listings(TenantId, ServiceId, AreaId) WHERE "Status" = 'Published'` and rewrites only rows whose count or status changed; sitemaps are chunked from a keyset query on the unique index |
| Twice / parallel: the gate job runs twice at once | The second `UPDATE` waits on the first's row locks, re-checks its `WHERE` and changes nothing; a later run with the same data returns no rows |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const RunQualityGate = (TenantId: string, Type: string) => Db.execute(sql`
  WITH Counts AS (
    SELECT P."Id", count(L."Id") AS "Items"
    FROM "SeoPages" P
    LEFT JOIN "Listings" L ON L."TenantId" = P."TenantId" AND L."ServiceId" = P."KeyA" AND L."AreaId" = P."KeyB" AND L."Status" = 'Published'
    WHERE P."TenantId" = ${TenantId}::uuid AND P."Type" = ${Type}
    GROUP BY P."Id"
  )
  UPDATE "SeoPages" P SET
    "ItemsCount" = C."Items",
    "Status" = CASE
      WHEN C."Items" = 0 THEN 'Gone'
      WHEN C."Items" >= 5 THEN 'Indexable'
      WHEN P."Status" = 'Indexable' AND C."Items" >= 3 THEN 'Indexable'
      ELSE 'NoIndex' END,
    "WasIndexable" = P."WasIndexable" OR C."Items" >= 5,
    "DataChangedAt" = CASE WHEN P."ItemsCount" IS DISTINCT FROM C."Items" THEN now() ELSE P."DataChangedAt" END
  FROM Counts C
  WHERE P."Id" = C."Id" AND P."TenantId" = ${TenantId}::uuid
    AND (P."ItemsCount" IS DISTINCT FROM C."Items" OR P."Status" <> CASE WHEN C."Items" = 0 THEN 'Gone' WHEN C."Items" >= 5 THEN 'Indexable'
      WHEN P."Status" = 'Indexable' AND C."Items" >= 3 THEN 'Indexable' ELSE 'NoIndex' END)
  RETURNING P."Id", P."Slug", P."Locale", P."Status"`)

export async function ResolvePage(TenantId: string, Locale: string, Type: string, Slug: string) {
  if (Slug.length > 120) return { Kind: "NotFound" as const }
  const [Page] = await Db.select({ Id: SeoPages.Id, Status: SeoPages.Status, WasIndexable: SeoPages.WasIndexable, CanonicalOf: SeoPages.CanonicalOf })
    .from(SeoPages).where(and(eq(SeoPages.TenantId, TenantId), eq(SeoPages.Locale, Locale), eq(SeoPages.Type, Type), eq(SeoPages.Slug, Slug)))
  if (!Page) {
    const [Moved] = await Db.select({ To: SeoRedirects.ToPath }).from(SeoRedirects)
      .where(and(eq(SeoRedirects.TenantId, TenantId), eq(SeoRedirects.FromPath, `/${Locale}/${Type}/${Slug}`)))
    return Moved ? { Kind: "Redirect" as const, To: Moved.To } : { Kind: "NotFound" as const }
  }
  if (Page.Status === "Gone") return { Kind: Page.WasIndexable ? "Gone" as const : "NotFound" as const }
  return { Kind: "Page" as const, Id: Page.Id, Robots: Page.Status === "Indexable" ? "index, follow" : "noindex, follow", CanonicalOf: Page.CanonicalOf }
}
```

The Next.js page (`frontend/seo-technical.md`) calls `ResolvePage` in `generateMetadata` and the page component: `Redirect` → `permanentRedirect`, `NotFound` → `notFound()`, `Gone` → a `410` from middleware or a route handler, `Page` → render with its `Robots` and canonical. The returned rows of `RunQualityGate` feed on-demand revalidation in batches. The duplicate-of-parent check is a second statement per type comparing result sets by hash. The gate statement was run on PostgreSQL 16 with 0, 3, 4 and 6 items: `Gone`, `NoIndex`, `NoIndex`, `Indexable`; the 6-item page dropping to 4 stayed `Indexable`; a repeat run returned no rows.

## Verify

- [ ] `[M]` A combination with no results answers `404` or `410`, never `200`.
- [ ] `[M]` A random slug costs one index lookup (check `EXPLAIN`) and is not cached as a page.
- [ ] `[M]` `/sitemap.xml` chunks contain only `Indexable` rows.
- [ ] `[S]` A page at 4 items that was indexable stays indexable; a new one at 4 is `noindex`.
- [ ] `[S]` Misspelled city slugs answer one `301` to the canonical, with no chain.
- [ ] `[S]` `hreflang` appears only when both language rows are indexable.
- [ ] `[A]` A new page type ships in waves with the indexing report reviewed between them.

## Pitfalls

- **Generating every service × every area** → tens of thousands of thin pages and a site-wide quality hit → allow-list and quality gate.
- **"No results found" with `200`** → soft 404s waste crawl budget → `404`/`410`.
- **Swapping the city name in the same paragraph** → duplicate content in the search engine's eyes → real per-page data.
- **Rebuilding every page on deploy** → hour-long builds and stale pages → ISR plus targeted revalidation.

## Related

`frontend/seo-technical.md` · `domains/commerce/product-feeds-seo.md` · `frontend/landing-pages.md` · `domains/egypt/addresses-governorates.md` · `domains/egypt/arabic-text-search.md` · `backend/data/money.md`
