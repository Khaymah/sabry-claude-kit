# Basic product recommendations

- **Situation:** "customers also bought", "you may also like", "recommended for you" on the home page, related items under a product, "use AI to suggest products", cross-sell in the cart, "frequently bought together".
- **Skip when:** the catalogue has under ~50 products (a hand-picked "related" field is better), or a commerce platform already provides recommendations. Similar-by-meaning items and the embedding lifecycle: `ai/semantic-search.md`.
- **Decision:** recommendations are precomputed, not generated: a nightly job builds `ProductPairs` from completed orders (co-purchase by distinct customers, with a minimum count), "similar" comes from the existing embeddings, and the read path is one indexed query that re-checks stock, visibility and tenant at request time, falling back to category best sellers; no LLM picks products in the request path. Table names, windows and thresholds are defaults when the project has none; the owner's merchandising rules (pinned items, excluded categories) win; tenant scoping and the privacy threshold are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any store with order history: nightly co-purchase pairs, read-time filters, category fallback |
| Standard | Real traffic: personal "for you" from the last purchases, click and add-to-cart tracking, sensitive-category exclusion |
| Advanced | Large catalogues: lift scoring, A/B tests through flags, embeddings blended with co-purchase, per-segment reports |

## Rules

### Minimum — always, never cut

- Pairs come from completed (paid, not refunded) orders in a rolling window (default 180 days), counted by distinct customers, never by line count, so one wholesale buyer does not dominate.
- A pair is kept only when at least 5 distinct customers bought both (default). Below that, "people who bought X also bought Y" can reveal one customer's basket.
- Ignore baskets over 50 lines (default): they are wholesale or staff orders and make the self-join explode.
- Keep the top 20 related items per product. Rebuild per tenant in one transaction (delete then insert), so readers see the old or the new set, never half.
- The read query filters at request time: same tenant, product active, in stock, visible on this channel and branch, not already in the cart. Prices come from `Products` at render time, never from the pair table.
- The product id in the route is loaded through the tenant filter first; another tenant's id → `404`. `Limit` is an integer 1–20, else `400 VALIDATION_FAILED`.
- Fewer than 4 pairs → fill from best sellers in the same category over 30 days, excluding the product itself and the items already returned.
- No model call in the request path: it adds seconds and cost, and a model can name products that do not exist or belong to another tenant.

### Standard — adds

- Categories the owner marks sensitive (pharmacy, intimate items, health tests) are never used as a source or a target of co-purchase pairs.
- "For you": union the pairs of the customer's last 5 distinct purchased products, weighted by recency, minus what they already bought (except consumables the owner marks repeatable). Anonymous visitors get best sellers.
- Log impressions and clicks as events with `RecSource` (`CoPurchase`, `Similar`, `Fallback`) and position (`backend/reporting/event-tracking.md`); judge the feature by add-to-cart rate from recommendations, not by clicks alone.
- Cache the read result per `(TenantId, ProductId, Channel)` for 5 minutes (`backend/reliability/caching.md`); stock is re-checked at add-to-cart anyway.
- The rebuild job is a pg-boss schedule with one runner per tenant (`backend/reliability/single-runner-leader.md`).

### Advanced — adds

- Score by lift (`Customers(A,B) / (Customers(A) × Customers(B) / AllCustomers)`) with a minimum count, so best sellers do not appear under every product.
- Blend `Similar` items from `ai/semantic-search.md` for products with few orders; test the blend behind a percentage flag (`ai/ai-rollout-flags.md`).
- Owner-pinned items and exclusions in a `RecommendationRules` table applied after scoring.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New product with no orders | Category best sellers; `RecSource = Fallback` in the events |
| Only 2 customers ever bought A and B together | Pair not stored (minimum 5); no basket is revealed |
| Related product went out of stock an hour after the nightly build | Filtered by the read query's stock condition; the next item takes its place |
| Product deleted or hidden on this branch | Join to `Products` with `IsActive` and the channel filter drops it |
| `GET /products/:id/related` with another tenant's product id | Product lookup with the tenant filter → `404`; the pair table is never queried |
| `?limit=1000` or `?limit=abc` | `400 VALIDATION_FAILED` (`Max: 20`) |
| One B2B customer orders 400 lines every week | Baskets over 50 lines ignored; distinct-customer counting caps their weight at 1 |
| Pharmacy item bought with baby formula | Sensitive category excluded; never shown as "customers also bought" |
| Data at 100×: 5M order lines, 200k products | Job per tenant with bounded baskets and the window; `ProductPairs` ≤ 20 rows per product with index `(TenantId, ProductId, Score DESC)`; read is one index range scan plus a join on the primary key |
| Twice / parallel: the nightly rebuild starts twice for one tenant | `pg_try_advisory_xact_lock` on the tenant key; the second exits; one consistent set |
| A refund cancels an order after the build | Next nightly build excludes it; recommendations are allowed to be one day stale |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RebuildPairs(TenantId: string) {
  await db.transaction(async (Tx) => {
    const [Lock] = await Tx.execute<{ Ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtext('pairs:' || ${TenantId})) AS "Ok"`)
    if (!Lock.Ok) return
    await Tx.delete(ProductPairs).where(eq(ProductPairs.TenantId, TenantId))
    await Tx.execute(sql`
      WITH Baskets AS (
        SELECT O."Id", O."CustomerId" FROM "Orders" O
        WHERE O."TenantId" = ${TenantId} AND O."Status" = 'Completed' AND O."PlacedAt" >= now() - interval '180 days'
          AND (SELECT count(*) FROM "OrderLines" L WHERE L."TenantId" = O."TenantId" AND L."OrderId" = O."Id") <= 50
      ), Lines AS (
        SELECT DISTINCT B."CustomerId", L."ProductId" FROM Baskets B
        JOIN "OrderLines" L ON L."TenantId" = ${TenantId} AND L."OrderId" = B."Id"
        JOIN "Products" P ON P."TenantId" = ${TenantId} AND P."Id" = L."ProductId" AND P."IsSensitive" = false
      ), Pairs AS (
        SELECT A."ProductId", B."ProductId" AS "RelatedId", count(DISTINCT A."CustomerId") AS "Customers"
        FROM Lines A JOIN Lines B ON B."CustomerId" = A."CustomerId" AND B."ProductId" <> A."ProductId"
        GROUP BY 1, 2 HAVING count(DISTINCT A."CustomerId") >= 5
      )
      INSERT INTO "ProductPairs" ("TenantId", "ProductId", "RelatedId", "Score")
      SELECT ${TenantId}, "ProductId", "RelatedId", "Customers" FROM (
        SELECT *, row_number() OVER (PARTITION BY "ProductId" ORDER BY "Customers" DESC) AS "Rank" FROM Pairs
      ) R WHERE "Rank" <= 20`)
  })
}

export async function Related(TenantId: string, ProductId: string, Limit: number, Channel: string, InCart: string[]) {
  const Rows = await db.select({ Id: Products.Id, Name: Products.Name, PriceMinor: Products.PriceMinor })
    .from(ProductPairs)
    .innerJoin(Products, and(eq(Products.TenantId, ProductPairs.TenantId), eq(Products.Id, ProductPairs.RelatedId)))
    .where(and(eq(ProductPairs.TenantId, TenantId), eq(ProductPairs.ProductId, ProductId),
      eq(Products.IsActive, true), gt(Products.StockQty, 0), arrayContains(Products.Channels, [Channel]), notInArray(Products.Id, InCart)))
    .orderBy(desc(ProductPairs.Score)).limit(Limit)
  if (Rows.length >= Math.min(4, Limit)) return { Source: "CoPurchase", Items: Rows }
  const Fill = await CategoryBestSellers(TenantId, ProductId, Limit - Rows.length, [ProductId, ...InCart, ...Rows.map((R) => R.Id)])
  return { Source: Rows.length ? "Mixed" : "Fallback", Items: [...Rows, ...Fill] }
}
```

The pairs here are customer-level within the window ("bought both, in any orders"), which is steadier than same-basket pairs for small stores; switch `Lines` to `(OrderId, ProductId)` for strict "bought together". The route loads the product with the tenant filter and validates `Limit` and the cart ids (≤ 100 uuids, from the session's cart, not the query string) before calling `Related`; `notInArray` with an empty list matches every row. Index `OrderLines (TenantId, OrderId)` and `Orders (TenantId, Status, PlacedAt)` for the job.

Other stacks: the same SQL; a warehouse can run the job when the operational database is small.

## Verify

- [ ] `[M]` A pair bought by 4 distinct customers is absent; 5 makes it appear.
- [ ] `[M]` An out-of-stock related product never appears in the response.
- [ ] `[M]` Another tenant's product id returns `404`.
- [ ] `[S]` Sensitive-category products appear in no pair rows.
- [ ] `[S]` Two parallel rebuilds for one tenant leave one consistent set.
- [ ] `[A]` The A/B report shows add-to-cart rate per `RecSource`.

## Pitfalls

- **Asking a model to recommend products live** → slow pages, invented ids → precomputed pairs.
- **Counting lines instead of customers** → one wholesaler decides every page → distinct customers.
- **Storing prices in the pair table** → stale prices shown → join `Products` at read time.
- **No minimum count** → a customer's private basket is visible to everyone → threshold.

## Related

`ai/semantic-search.md` · `backend/reporting/event-tracking.md` · `backend/reliability/caching.md` · `backend/reliability/single-runner-leader.md` · `domains/commerce/product-variants-skus.md` · `backend/data/multi-tenancy.md`
