# Reviews and ratings

- **Situation:** customers rate and review products or vendors, "verified purchase" badge, one review per order item, edit or delete a review, average rating and count on the product page, fake reviews, vendor replies, rating recalculated after removal, "the average is wrong".
- **Skip when:** ratings come from an external widget or service that stores and computes them.
- **Decision:** a review is allowed only for a delivered order line the reviewer bought, unique per `(OrderLineId)`, and the product's `RatingSum` and `RatingCount` are changed by relative updates in the same transaction as every insert, edit, hide or delete, so the average is always `RatingSum / RatingCount` and never drifts; a nightly job verifies it from the rows.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Stars and text from verified buyers, one per order line, average on the product |
| Standard | Edits, moderation and reports, vendor rating, vendor replies, Arabic text checks |
| Advanced | Weighted or Bayesian ranking score, fraud detection, helpful votes, media in reviews |

## Rules

### Minimum — always, never cut

- Eligibility on the server: an order line that is not the caller's in this tenant is `404` (`backend/auth/rbac.md`); the caller's own line whose vendor order is not `Delivered` (only paid or shipped) is `403 REVIEW_NOT_ALLOWED` (default code; keep the project's).
- Unique `(TenantId, OrderLineId)` on reviews: one review per purchased line; buying the same product twice allows two reviews, each tied to its line.
- `Rating` is an integer 1–5 with a `CHECK`; text 0–2,000 chars and title ≤ 120 validated at the edge; rendered as text, never HTML. Review creation is rate limited per user.
- `Products.RatingSum` and `RatingCount` change only by relative updates in the review's transaction: insert `+r, +1`; edit `+(new−old), 0`; hide or delete `−r, −1`. Never recompute and overwrite from the app.
- Display average = `RatingSum / RatingCount` rounded once for display (one decimal); stored values stay integers.

### Standard — adds

- Review window: allowed from delivery until N days after it (default 90), measured in Cairo days.
- Edits allowed within N days (default 30) and keep the previous text in a history row; an edit of a hidden review does not touch the counters.
- Moderation: reviews with links, phone numbers, banned words (normalised Arabic, `backend/data/search.md`) are held `Pending` and not counted until approved; approval adds to the counters, rejection never did.
- Reports from other customers hide a review for review after N distinct reports; hiding subtracts from the counters in the same transaction as the status change.
- Vendors can reply once per review; they cannot edit, hide or delete customer reviews; disputes about a review go to moderators.
- Vendor rating is aggregated from the same reviews (counters on `Vendors` updated in the same transaction), or from a separate vendor-service rating if the owner wants delivery and service rated apart.
- Incentivised reviews (coupon for a review) are flagged on the review and shown as such, or not allowed, per the owner's rule.

### Advanced — adds

- Ranking score uses a Bayesian average `(C × M + Sum) / (C + Count)` with platform mean `M` and weight `C`, so one 5-star review does not outrank 500 reviews at 4.8; display still shows the true average.
- Fraud signals: many reviews from new accounts, same device or address, burst after a coupon; flagged reviews are excluded from the counters pending review.
- Helpful votes: unique `(TenantId, ReviewId, UserId)`, counter by relative update.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer reviews a product whose order is `Shipped`, not `Delivered` | `403 REVIEW_NOT_ALLOWED`; allowed after delivery |
| Same customer, same order line, second review | Unique `(TenantId, OrderLineId)` → `409 ALREADY_REVIEWED` with the existing review id |
| Customer edits 5 stars to 2 | Counters: `RatingSum` −3, `RatingCount` unchanged; average updated in the same transaction |
| Moderator hides a 1-star review | Counters −1 and −1; un-hiding adds them back once (guarded status update) |
| Order refunded after the review | Review stays visible but loses "verified purchase" if the owner says so; counters unchanged unless it is hidden |
| Customer deletes a review, then tries to review the same line again | Delete is a soft delete that keeps the row, so unique `(TenantId, OrderLineId)` still holds: `409 ALREADY_REVIEWED`; if the owner allows re-review, the old row is restored and edited, never duplicated |
| Last review deleted, count reaches 0 | Average shown as "no ratings yet", never a division by zero or `NaN` |
| Review text with an Egyptian phone number to move the sale off-platform | Held `Pending` by the pre-check; not counted until approved |
| Old products whose counters were computed by a buggy job | One-off backfill from the rows, then the nightly check; mismatches alert, never silent overwrite in production |
| Data at 100×: 1M reviews on a popular product, 2k product-page reads/s | Product page reads two counter columns; review list is keyset-paginated 20 at a time on partial index `(TenantId, ProductId, CreatedAt DESC, Id) WHERE "Status" = 'Published'`; never `COUNT(*)` or `AVG` per request |
| Twice / parallel: double submit of the same review, or two moderators hide it at once | Unique `(TenantId, OrderLineId)` stops the second insert; guarded `WHERE "Status" = 'Published'` makes the second hide a no-op, so counters move once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CreateReview(TenantId: string, UserId: string, OrderLineId: string, Rating: number, Text: string) {
  if (!Number.isInteger(Rating) || Rating < 1 || Rating > 5) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Rating", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Line] = await Tx.select({ ProductId: OrderLines.ProductId, Status: VendorOrders.Status })
      .from(OrderLines).innerJoin(VendorOrders, eq(VendorOrders.Id, OrderLines.VendorOrderId)).innerJoin(Orders, eq(Orders.Id, VendorOrders.OrderId))
      .where(and(eq(OrderLines.Id, OrderLineId), eq(Orders.TenantId, TenantId), eq(Orders.UserId, UserId)))
    if (!Line) throw new AppError("ORDER_LINE_NOT_FOUND", 404)
    if (Line.Status !== "Delivered") throw new AppError("REVIEW_NOT_ALLOWED", 403)
    const Status = NeedsModeration(Text) ? "Pending" : "Published"
    const [Review] = await Tx.insert(Reviews).values({ TenantId, UserId, OrderLineId, ProductId: Line.ProductId, Rating, Text, Status })
      .onConflictDoNothing({ target: [Reviews.TenantId, Reviews.OrderLineId] }).returning()
    if (!Review) throw new AppError("ALREADY_REVIEWED", 409)
    if (Status === "Published") await AdjustRating(Tx, TenantId, Line.ProductId, Rating, 1)
    return Review
  })
}

export async function AdjustRating(Tx: TTx, TenantId: string, ProductId: string, SumDelta: number, CountDelta: number) {
  await Tx.update(Products)
    .set({ RatingSum: sql`${Products.RatingSum} + ${SumDelta}`, RatingCount: sql`${Products.RatingCount} + ${CountDelta}` })
    .where(and(eq(Products.Id, ProductId), eq(Products.TenantId, TenantId)))
}
```

Every status change (approve, hide, unhide, delete) is a guarded update followed by `AdjustRating` only when a row came back, so replays move nothing.

Other stacks: the same relative counter updates; Laravel `increment` in the same DB transaction.

## Verify

- [ ] `[M]` A customer cannot review someone else's order line (404), a line not yet delivered (403), nor one order line twice (409).
- [ ] `[M]` After 100 parallel reviews and 20 hides, `RatingSum` and `RatingCount` equal the sums over published rows.
- [ ] `[S]` Editing 5 → 2 changes the sum by −3 and leaves the count.
- [ ] `[S]` A review held for moderation does not change the average until approved.
- [ ] `[A]` A product with one 5-star review ranks below one with 500 reviews averaging 4.8.

## Pitfalls

- **`AVG(Rating)` on every product page** → slow pages at scale → counters.
- **Counter recomputed in JS and saved** → lost updates under concurrent reviews → relative updates.
- **Verified purchase checked on `Paid`** → reviews of items never received → `Delivered`.

## Related

`domains/marketplace/listing-moderation.md` · `domains/marketplace/search-ranking.md` · `domains/marketplace/multi-vendor-orders.md` · `backend/data/concurrency.md` · `backend/data/search.md`
