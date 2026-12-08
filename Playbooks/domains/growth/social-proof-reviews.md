# Social proof and review requests

- **Situation:** asking customers for a review after delivery, "rate your order" by WhatsApp or email, star ratings and review counts on product cards, "120 people bought this this week", "only 2 left", "Ahmed from Alexandria just bought…" pop-ups, testimonials with names and photos on the homepage, stars in Google results, "are these numbers real?".
- **Skip when:** storing reviews, one review per order line, averages, moderation and vendor replies: `domains/marketplace/reviews-ratings.md` (this file adds asking for reviews and showing proof); sale prices and "was" prices: `domains/commerce/sale-price-display.md`.
- **Decision:** every number shown as social proof is computed from business tables (paid orders, published reviews, the stock ledger) through cached rollups, rounded down to a coarse bucket and hidden below a minimum, and never typed by an admin or generated; review requests go to every eligible delivered order (no filtering by predicted happiness), once per order, after the return-risk period, through a single-use token link that can only review that order's lines; names, photos and purchase pop-ups need the customer's recorded consent. Delays, buckets and minimums are defaults when the project has none; the owner's and lawyer's rules on reviews and claims win. Real numbers only, no review gating and consent for personal data are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Stars and counts on product pages, one review request per order |
| Standard | Purchase counters, low-stock notes, testimonials, structured data |
| Advanced | Live purchase pop-ups, several channels for requests, per-tenant stores on a platform |

## Rules

### Minimum — always, never cut

- No fabricated or admin-typed numbers: counts, ratings, "bought this week", "left in stock" and "viewing now" come from queries over real rows; a feature that cannot be computed is not shown. Misleading claims fall under consumer protection rules: confirm wording with the owner's lawyer.
- Review requests go to all eligible orders: delivered, not refunded or returned, no open complaint, not reviewed yet. Never send them only to customers predicted to be happy (review gating), and never route unhappy ones away from the public form.
- One request per order: `ReviewRequests` unique on `(TenantId, OrderId)`, sent by a job through the outbox; the eligibility check repeats at send time.
- The link carries a random token (stored hashed, 30-day expiry) that opens a form for that order's lines only, without signing in; it never signs the customer in. The review itself follows `domains/marketplace/reviews-ratings.md` (unique per order line).
- Ratings shown are `RatingSum / RatingCount` from the product row, always with the count ("4.6 · 38 reviews").
- Every counter and rating query is tenant-scoped; one store's numbers never include another's orders.

### Standard — adds

- Request timing: default 3 days after delivery (after most returns happen), at 10:00 local and inside the send window (`domains/messaging/consent-quiet-hours.md`); the request is a marketing kind unless the lawyer confirms it counts as service follow-up.
- Purchase counters come from an hourly rollup of paid order lines per product (`backend/reporting/time-series-rollups.md`), shown floored to buckets (10+, 50+, 100+, 500+) and hidden under 10; the window is stated on the badge ("this week").
- "Only N left" appears only when the available quantity from the stock ledger is at or below a threshold (default 5), read with a cache of at most 60 seconds, and never for made-to-order or unlimited items.
- Testimonials store the customer's consent for exactly what is shown (quote, first name, city, photo) with a `Consents` row; withdrawing removes it from pages and purges the CDN cache.
- Structured data: `aggregateRating` only on product pages that show the same rating and count; never on the homepage for the business itself (Google does not show review stars for self-serving reviews of a business or organisation on its own site; check its current structured-data guidelines).
- Incentivised reviews are labelled or not allowed, per the owner (`domains/marketplace/reviews-ratings.md`).

### Advanced — adds

- Purchase pop-ups show only buyers who consented, as first name and governorate, at least one hour after purchase, never for sensitive product categories (health, intimate items) and never in a governorate with fewer than 20 buyers that week.
- Review requests escalate once by another channel (email, then WhatsApp template) if not opened in 5 days, inside the same `ReviewRequests` row.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order delivered, then fully returned on day 2 | Eligibility check at send time on day 3 fails; the request row is `Skipped` with `Returned` |
| Customer reviews from the request link twice | The second submit for the same order line gets `409 ALREADY_REVIEWED` (unique key of `domains/marketplace/reviews-ratings.md`) |
| Link forwarded to a friend | The friend can review only that order's lines once; no account access, no other order |
| Expired or tampered token | `404`; nothing revealed about the order |
| Product with 7 sales this week | Badge hidden (below 10); never "7 bought" and never rounded up |
| 137 sales this week | "100+ bought this week" |
| Stock shows 3 available, two carts check out at once | The badge may lag up to 60 s; stock itself is protected by the reservation rules, not the badge |
| Customer withdraws consent for her testimonial | Removed from the page and cache within the purge time; the review itself stays anonymous if she keeps it |
| Admin types "500 happy customers" into a banner field | No such field: counters are computed; free banner text is reviewed copy, not a number widget |
| Store B's product page asks for store A's counters | Queries carry B's `TenantId`; A's data is never included or reachable |
| Data at 100×: 50,000 products, 3,000 product-page views a second | Badges read the hourly rollup and the product's counter columns, cached per product for 5 minutes; no `COUNT(*)` on orders per view |
| Twice / parallel: the review-request job runs twice for one order | Unique `(TenantId, OrderId)` on `ReviewRequests`: one row, one message |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Buckets = [500, 100, 50, 10]

export const PurchaseBadge = (Count: number) => {
  const Floor = Buckets.find((B) => Count >= B)
  return Floor ? `${Floor}+` : null
}

export async function WeeklyBuyers(TenantId: string, ProductId: string, Now: Date) {
  const [Row] = await Db.select({ Units: sql<string>`COALESCE(sum(${ProductSalesHourly.OrdersCount}), 0)` }).from(ProductSalesHourly)
    .where(and(eq(ProductSalesHourly.TenantId, TenantId), eq(ProductSalesHourly.ProductId, ProductId),
      gte(ProductSalesHourly.Hour, new Date(Now.getTime() - 7 * 86_400_000))))
  return PurchaseBadge(Number(Row.Units))
}

export const ScheduleReviewRequests = (Now: Date) => Db.execute(sql`
  INSERT INTO "ReviewRequests" ("TenantId", "OrderId", "Status", "DueAt")
  SELECT O."TenantId", O."Id", 'Pending', O."DeliveredAt" + interval '3 days'
  FROM "Orders" O
  WHERE O."Status" IN ('Delivered', 'Completed')
    AND O."DeliveredAt" >= ${new Date(Now.getTime() - 10 * 86_400_000).toISOString()}::timestamptz
    AND O."DeliveredAt" < ${new Date(Now.getTime() - 3 * 86_400_000).toISOString()}::timestamptz
  ON CONFLICT ("TenantId", "OrderId") DO NOTHING
  RETURNING "TenantId", "Id"`)

export async function ReviewEligible(Tx: TTx, TenantId: string, OrderId: string) {
  const [Row] = await Tx.select({ Id: Orders.Id }).from(Orders).where(and(
    eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId), inArray(Orders.Status, ["Delivered", "Completed"]),
    sql`NOT EXISTS (SELECT 1 FROM "Returns" R WHERE R."TenantId" = ${TenantId}::uuid AND R."OrderId" = ${OrderId}::uuid AND R."Status" <> 'Rejected')`,
    sql`NOT EXISTS (SELECT 1 FROM "Complaints" C WHERE C."TenantId" = ${TenantId}::uuid AND C."OrderId" = ${OrderId}::uuid AND C."ClosedAt" IS NULL)`,
    sql`NOT EXISTS (SELECT 1 FROM "Reviews" V WHERE V."TenantId" = ${TenantId}::uuid AND V."OrderId" = ${OrderId}::uuid)`))
  return Boolean(Row)
}
```

`ScheduleReviewRequests` runs hourly over a 7-day band of deliveries (index `("Status", "DeliveredAt")`), so a missed run catches up and the unique key prevents duplicates; the send job claims rows whose `DueAt` passed, calls `ReviewEligible` in its transaction, marks the row `Skipped` or enqueues the message with a token link. The scheduler is a system job across tenants under the worker role; `ReviewEligible` and the send carry the tenant. `ProductSalesHourly` counts paid orders per product and hour, refreshed by the rollup job. `Completed` is included because `domains/commerce/order-state-machine.md` moves `Delivered` orders on to it. The scheduling insert was run on PostgreSQL 16: a second run inserts nothing, orders delivered under 3 days ago wait.

## Verify

- [ ] `[M]` `grep` finds no hard-coded or admin-editable number in social-proof components.
- [ ] `[M]` A returned or complained-about order gets no review request; all other delivered orders do, regardless of past ratings.
- [ ] `[M]` A request token opens only its own order and cannot be used twice for the same line.
- [ ] `[S]` 7 sales show no badge; 137 show "100+".
- [ ] `[S]` Withdrawn testimonial consent removes it from the cached homepage.
- [ ] `[S]` `aggregateRating` in the product page JSON-LD equals the visible rating and count.
- [ ] `[A]` A purchase pop-up never shows a buyer without consent or within the first hour.

## Pitfalls

- **Asking only happy customers (NPS ≥ 9) for public reviews** → review gating, platform penalties and a misleading rating → ask everyone eligible.
- **"Fake it till you make it" counters** → consumer-protection risk and lost trust when noticed → computed numbers, hidden when small.
- **Requesting a review the day of delivery** → reviews of the courier, not the product, and requests to customers who then return → after the return-risk period.
- **Counting carts or page views as "bought"** → inflated claims → paid order lines only.

## Related

`domains/marketplace/reviews-ratings.md` · `domains/commerce/sale-price-display.md` · `domains/messaging/consent-quiet-hours.md` · `domains/messaging/transactional-vs-marketing.md` · `backend/reporting/time-series-rollups.md` · `frontend/seo-technical.md` · `security/privacy-law-egypt.md`
