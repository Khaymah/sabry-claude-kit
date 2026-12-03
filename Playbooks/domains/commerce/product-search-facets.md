# Product search filters and facets

- **Situation:** category or search page with filters on the side ("فلتر بالماركة والمقاس والسعر"), counts next to each value ("Samsung (24)"), several brands ticked at once, price range slider, "in stock only", "I ticked Red and the other colours disappeared", "the count says 12 but the page shows 9", slow filter pages on big catalogs.
- **Skip when:** text matching, Arabic folding and indexes for the search box are `backend/data/search.md`; the filter UI, URL state and `noindex` rules are `frontend/product-filters-ui.md`; ranking and sponsored results are `domains/marketplace/search-ranking.md`; a search engine (Meilisearch, Typesense) already owns facets and we only feed it through the outbox.
- **Decision:** facets are computed in Postgres from the same product set the result list uses, as disjunctive facets: values of one attribute combine with OR, different attributes with AND, and each attribute's counts are taken with every filter applied except its own; counts are distinct products, only `IsFilterable` attributes appear, and malformed filters are `400` while well-formed but unknown ids are dropped and echoed back as not applied. Move to a search engine only when measured p95 says so. Parameter names, limits and codes the project already has win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Filters without counts, under 10,000 products |
| Standard | Counts per value, multi-select, price range, in-stock filter, shareable filter URLs |
| Advanced | Over a million products or 50+ filter requests/s: cached counts per catalog version, or a search engine fed by the outbox |

## Rules

### Minimum — always, never cut

- Filters are validated at the edge: at most 10 attribute groups, 1–20 option ids each, ids are UUIDs, price bounds converted once at the edge from the wire format (whole currency units in the URL, `frontend/product-filters-ui.md`) to integer minor units, never floats, sort from a whitelist, page size 1–50 → else `400 VALIDATION_FAILED` with `Details` (`backend/api/filters-sorting.md`).
- Option ids are resolved with the tenant filter and `IsFilterable`; an id that does not resolve (deleted value, old shared link, another tenant) is dropped, and the response returns `Applied` so the UI unticks it. Never `404` the whole page for a stale filter.
- Every query (base set, flags, counts, list) carries `TenantId`, and only active, non-deleted products are counted; a draft product never appears in a count.
- Values are joined by `OptionId`, never by label text (`domains/commerce/catalog-categories-attributes.md`).

### Standard — adds

- Disjunctive counting: for the selected attributes A and B, A's counts use B's filter only, B's counts use A's filter only, unselected attributes use both. One query with a flag per selected attribute, never one query per facet.
- A count is distinct products (`ProductAttributeValues` is unique per `(ProductId, AttributeId, OptionId)`, so `COUNT(*)` per option is already distinct), never variants or value rows.
- Counts are returned for every value present in the unfiltered category set, zero included (`COUNT(*) FILTER (WHERE …)`), so the UI can disable a zero option or keep a selected one visible to untick (`frontend/product-filters-ui.md`).
- Variant filters ("size M" + "in stock") match a single variant that has the option and available stock (`EXISTS` on one variant row joined to `ChannelAvailability`), never "product has M" AND "product has stock" separately (`domains/inventory/multi-warehouse-allocation.md`).
- Price filter and price facet use the variant's stored `PriceMinor` (or a sale price cached on the variant), compared as integers; promotions computed at checkout are not filterable (`domains/commerce/promotions-pricing-rules.md`).
- Filter keys are canonicalised (attribute ids sorted, option ids sorted), so the same selection is one cache key; which filtered URLs are indexable is `frontend/seo-technical.md`.
- The result list uses keyset pagination on the sort key plus `Id`; offset capped at 200 (`backend/api/pagination.md`).

### Advanced — adds

- Facet results cached per `(TenantId, CategoryId, canonical filter, CatalogVersion)` for 60 s; any product, value or stock-status change bumps the version or the cache entry expires.
- Above the measured limit, the same contract is served by a search engine: products indexed as documents with option ids and per-variant stock flags, fed by outbox events in order per product; the API shape stays the same.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Colour = Red ticked | The Colour facet still lists Blue and Green with their counts (its own filter excluded); Brand counts include only red products |
| Red and Blue ticked, plus Brand = Samsung | Results: (Red OR Blue) AND Samsung; Colour counts use Samsung only, Brand counts use Red OR Blue only |
| A product with Red and Blue values (multi-enum) | Counted once under Red and once under Blue; listed once in results |
| "Size M" and "in stock" when M is sold out but L is in stock | Product excluded: no single variant is M and available |
| Shared link with an option id since deleted, or from another tenant | Dropped silently from the query, `Applied` omits it, 200 with the remaining filters |
| `?MinPrice=abc`, 30 attribute groups, page size 1000 | `400 VALIDATION_FAILED` with one `Details` entry per field |
| Price range 100–50 (min above max) | `400 VALIDATION_FAILED` (`Field: "MinPrice"`, `Code: "min_above_max"`) |
| Draft or deleted product carrying the filtered value | Not counted, not listed |
| Data at 100× (1M products, 15M value rows, 50 filter requests/s) | Index `(TenantId, AttributeId, OptionId, ProductId)`; base set from the category path prefix index; one facet query under 200 ms p95 on a 50k-product category, else cache per `CatalogVersion` or move to a search engine |
| Twice / parallel: the same filter page requested by 500 visitors after a campaign | Standard: 500 read-only facet queries, each one statement, same counts, no locks or writes; Advanced: canonical key → one cache fill (single-flight per key), the rest read it |
| Stock changes between facet count and the click | Count is a hint; the list query is the truth and may show one fewer item; never block on it |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TFacet = { AttributeId: string; OptionId: string; Count: number }

export async function CategoryFacets(TenantId: string, CategoryId: string, Raw: Record<string, string[]>) {
  const Groups = Object.entries(Raw)
  if (Groups.length > 10 || Groups.some(([A, O]) => !IsUuid(A) || O.length === 0 || O.length > 20 || !O.every(IsUuid))) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Filters", Code: "invalid" }])
  const [Category] = await db.select({ Path: Categories.Path }).from(Categories).where(and(eq(Categories.TenantId, TenantId), eq(Categories.Id, CategoryId)))
  if (!Category) throw new AppError("CATEGORY_NOT_FOUND", 404)
  const AllIds = Groups.flatMap(([, O]) => O)
  const Known = AllIds.length === 0 ? [] : await db.select({ Id: AttributeOptions.Id, AttributeId: AttributeOptions.AttributeId }).from(AttributeOptions)
    .innerJoin(Attributes, and(eq(Attributes.Id, AttributeOptions.AttributeId), eq(Attributes.TenantId, TenantId), eq(Attributes.IsFilterable, true)))
    .where(and(eq(AttributeOptions.TenantId, TenantId), inArray(AttributeOptions.Id, AllIds)))
  const Applied = new Map<string, string[]>()
  for (const K of Known) if (Raw[K.AttributeId]?.includes(K.Id)) Applied.set(K.AttributeId, [...(Applied.get(K.AttributeId) ?? []), K.Id])
  const Selected = [...Applied].sort(([A], [B]) => A.localeCompare(B))
  const FlagColumns: SQL[] = Selected.map(([AttributeId, OptionIds], I) => sql`EXISTS (SELECT 1 FROM "ProductAttributeValues" X WHERE X."TenantId" = ${TenantId} AND X."ProductId" = B."Id" AND X."AttributeId" = ${AttributeId} AND ${inArray(sql`X."OptionId"`, OptionIds)}) AS ${sql.identifier(`F${I}`)}`)
  const Passes = (Except: SQL | null): SQL[] => Selected.map(([AttributeId], I) => Except ? sql`(${Except} = ${AttributeId} OR F.${sql.identifier(`F${I}`)})` : sql`F.${sql.identifier(`F${I}`)}`)
  const Rows = await db.execute<TFacet>(sql`
    WITH B AS (
      SELECT DISTINCT P."Id" FROM "Products" P
      JOIN "ProductCategories" PC ON PC."ProductId" = P."Id" AND PC."TenantId" = ${TenantId}
      JOIN "Categories" C ON C."Id" = PC."CategoryId" AND C."TenantId" = ${TenantId} AND starts_with(C."Path", ${Category.Path})
      WHERE P."TenantId" = ${TenantId} AND P."IsActive" AND NOT P."IsDeleted"
    ), F AS (
      SELECT B."Id" ${FlagColumns.length ? sql`, ${sql.join(FlagColumns, sql`, `)}` : sql``} FROM B
    )
    SELECT V."AttributeId", V."OptionId", (COUNT(*) FILTER (WHERE ${sql.join([sql`true`, ...Passes(sql`V."AttributeId"`)], sql` AND `)}))::int AS "Count"
    FROM F JOIN "ProductAttributeValues" V ON V."ProductId" = F."Id" AND V."TenantId" = ${TenantId} AND V."OptionId" IS NOT NULL
    JOIN "Attributes" A ON A."Id" = V."AttributeId" AND A."TenantId" = ${TenantId} AND A."IsFilterable"
    GROUP BY V."AttributeId", V."OptionId"`)
  return { Applied: Object.fromEntries(Selected), Facets: [...Rows] }
}
```

`Passes(V."AttributeId")` counts a value row only when the product passes every selected filter except the one on that row's own attribute. All values are parameters; the only dynamic identifiers are the generated `F0…F9` aliases. The result list reuses `B` and `F` with every flag required.

Other stacks: Meilisearch and Typesense compute disjunctive facets natively when each attribute is a separate facet field and the OR groups are sent as separate filter expressions.

## Verify

- [ ] `[M]` A draft product with value Red changes no count.
- [ ] `[M]` An option id of tenant B in the query is dropped and absent from `Applied`.
- [ ] `[S]` With Red ticked, the Colour facet still shows Blue with the count it had before ticking.
- [ ] `[S]` Sum of counts for a single-enum attribute equals the result total when that attribute is not filtered.
- [ ] `[A]` 500 parallel identical requests run the count query once.

## Pitfalls

- **Counting with every filter applied, own attribute included** → ticking Red hides all other colours → disjunctive counts.
- **Counting value rows or variants** → "Samsung (37)" for 12 products → distinct products.
- **Size and stock as two separate `EXISTS`** → sold-out sizes still match → one variant row must satisfy both.
- **One query per facet** → 15 queries per page view → one query with flags.

## Related

`backend/data/search.md` · `frontend/product-filters-ui.md` · `backend/api/filters-sorting.md` · `domains/commerce/catalog-categories-attributes.md` · `domains/marketplace/search-ranking.md` · `backend/reliability/caching.md`
