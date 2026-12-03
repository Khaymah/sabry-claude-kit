# Classifieds

- **Situation:** an OLX/Dubizzle-style site where people post ads for cars, phones, furniture or jobs and buyers contact the seller directly: free ads per category, paid packages, "featured" and "bump to top", ads expiring after 30 days, "show phone number", scrapers collecting sellers' numbers, the same ad posted 10 times, scam messages ("ابعتلي الكود اللي جالك"), mark as sold.
- **Skip when:** the platform takes the payment and ships (`domains/marketplace/multi-vendor-orders.md`); property portals (`domains/real-estate/property-listings.md` adds price history and agent rules on top of this); auctions (`domains/marketplace/auctions-bidding.md`).
- **Decision:** the money here is in posting rights and visibility, not the sale: free quotas and paid credits are consumed by one atomic conditional update in the same transaction as the publish, bump or feature they pay for; "live" is decided in the query (`Status = 'Live' AND "ExpiresAt" > now()`), never by a job alone; and the seller's phone leaves the server only to a signed-in user, once per listing per viewer, within a daily reveal quota. Quotas, durations and codes are defaults when the project has none; atomic consumption, the reveal quota and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Free ads with expiry, moderation of new ads, phone reveal for signed-in users |
| Standard | Per-category free quotas, paid credits for extra ads, bumps and featured, duplicate detection, scam filtering |
| Advanced | Business accounts with packages and sub-users, proxy numbers, pay-per-lead categories, scam classifiers |

## Rules

### Minimum — always, never cut

- `Listings(Id, TenantId, OwnerId, CategoryId, Status, ExpiresAt, BumpedAt, FeaturedUntil, ContactPhone, PhoneVisible)`, `BumpedAt NOT NULL` and set to the publish time (a NULL never passes the bump guard and sorts first under `DESC`); statuses `Pending → Live → Sold | Expired | Removed`; every public read filters `"Status" = 'Live' AND "ExpiresAt" > now()`.
- Edits of a live ad follow `domains/marketplace/listing-moderation.md` (revisions; title, photos, category and big price changes reviewed) and user content is rendered as text; a new account's first ads are pre-moderated.
- Bounds at the edge: title ≤ 120 chars, description ≤ 5,000, at most 15 photos (`backend/files/uploads.md`), price a non-negative integer in minor units or empty ("call for price"), phone through `NormalizePhone` (`domains/egypt/phone-numbers.md`) → else `400 VALIDATION_FAILED`.
- The phone is never in list or detail responses; `POST /listings/:id/reveal-phone` returns it to a signed-in user, records `PhoneReveals` unique `(TenantId, ListingId, ViewerId)`, and counts a new reveal against `RevealQuotas(TenantId, UserId, Day)` (default 30 a Cairo day) → over it `429 REVEAL_LIMIT_REACHED` with `Retry-After` to Cairo midnight (`security/scraping-bot-abuse.md`).
- An owner edits, bumps or deletes only his own ads (`OwnerId` from the session in the `WHERE`); another user's or tenant's ad id → `404 LISTING_NOT_FOUND`.

### Standard — adds

- Free quota per user, category and 30 days (default: 2 cars, 10 phones, 50 household); extra ads and bumps use `ListingCredits(TenantId, UserId, Kind, Remaining)` taken by `UPDATE … SET "Remaining" = "Remaining" - 1 WHERE "Remaining" >= 1 RETURNING` in the publishing transaction; no row → `409 NO_CREDITS`, nothing published.
- Credits are bought as packages through checkout; each purchase and use is a signed `CreditEntries` row with the cached `Remaining` changed in the same transaction, and the purchase gets a receipt (`domains/commerce/order-invoices.md`).
- Bump sets `BumpedAt = now()` with a guard `"BumpedAt" < now() - interval '24 hours'`; ordering is `FeaturedUntil > now()` first (capped slots, labelled), then `BumpedAt DESC`. Featured days extend from `GREATEST(now(), "FeaturedUntil")`, so buying twice adds up.
- Expiry: 30 days from publish (per category); renewing an expired ad uses the same quota rules; the expiry job only updates status for counts and notifications.
- Duplicates: a fingerprint of `NameKeyV2(title)` (`domains/egypt/arabic-text-search.md`), category, price band and the first photo's hash; the same owner posting a live duplicate gets `409 DUPLICATE_LISTING` with the existing id; another owner's duplicate goes to review (photo theft is a scam signal).
- Scam filtering on messages: links to payment or "verification" pages, requests for OTP codes or card numbers, and courier-payment stories are blocked or warned in the chat (`domains/messaging/in-app-chat.md`); new accounts are limited to 20 first messages a day.
- Reports go to the moderation queue with reporter trust weighting (`domains/content/ugc-moderation.md`).
- Sold, expired or removed ads stop revealing the phone at once.

### Advanced — adds

- Business accounts (dealers, agencies): monthly packages of slots and bumps, sub-users, one bill; slots are counted by a per-account counter, not a `COUNT`.
- Proxy numbers or in-app calls for sellers who hide their phone, so the number cannot be scraped at all.
- Pay-per-lead in some categories: a lead (reveal or first message) charges the advertiser once per buyer per listing, by the same unique key as the reveal.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ad with `ExpiresAt` one minute ago, expiry job not run | Not in search or detail (filtered by `now()`); reveal → `404 LISTING_NOT_FOUND` |
| User reveals the same ad's phone 5 times | One `PhoneReveals` row; quota counted once |
| Scraper account reveals 31 numbers in a day | The 31st gets `429 REVEAL_LIMIT_REACHED`; no number returned; account flagged at repeated hits |
| Last credit used by two parallel "publish" requests | The conditional decrement lets one through; the other gets `409 NO_CREDITS` and its ad is not published |
| Bump twice in one hour | Second matches no row → `409 BUMP_TOO_SOON`; the credit decrement in that transaction rolls back |
| The same owner reposts "ايفون 13 برو" as "آيفـون ١٣ برو" | `NameKeyV2` folds hamza, tatweel and Arabic digits to the same fingerprint → `409 DUPLICATE_LISTING` |
| Buyer message "ادخل على اللينك ده عشان تستلم الفلوس" with a link | Link blocked, warning shown to both sides, message kept for moderators |
| User B calls `DELETE /listings/:id` on user A's ad | `404 LISTING_NOT_FOUND` |
| Data at 100×: 5M live ads, 300 searches/s | Partial index `(TenantId, CategoryId, BumpedAt DESC, Id) WHERE "Status" = 'Live'` plus `ExpiresAt` filter, keyset pages of 30, list columns only; featured slots are a separate capped query on `(TenantId, CategoryId, FeaturedUntil) WHERE "Status" = 'Live'`; text search per `domains/marketplace/search-ranking.md` |
| Twice / parallel: double tap on "feature 7 days" | Idempotency key on the purchase (`backend/reliability/idempotency.md`): one charge, one extension |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RevealPhone(Ctx: TCtx, ListingId: string, Today: string, DailyLimit: number) {
  const { TenantId, UserId } = Ctx
  return db.transaction(async (Tx) => {
    const [L] = await Tx.select({ OwnerId: Listings.OwnerId, Phone: Listings.ContactPhone }).from(Listings)
      .where(and(eq(Listings.TenantId, TenantId), eq(Listings.Id, ListingId), eq(Listings.Status, "Live"), gt(Listings.ExpiresAt, sql`now()`), eq(Listings.PhoneVisible, true)))
    if (!L || !L.Phone) throw new AppError("LISTING_NOT_FOUND", 404)
    if (L.OwnerId === UserId) return { Phone: L.Phone }
    const [IsNew] = await Tx.insert(PhoneReveals).values({ TenantId, ListingId, ViewerId: UserId })
      .onConflictDoNothing({ target: [PhoneReveals.TenantId, PhoneReveals.ListingId, PhoneReveals.ViewerId] }).returning({ ListingId: PhoneReveals.ListingId })
    if (IsNew) {
      const [Quota] = await Tx.insert(RevealQuotas).values({ TenantId, UserId, Day: Today, Used: 1 })
        .onConflictDoUpdate({ target: [RevealQuotas.TenantId, RevealQuotas.UserId, RevealQuotas.Day], set: { Used: sql`${RevealQuotas.Used} + 1` }, setWhere: lt(RevealQuotas.Used, DailyLimit) })
        .returning({ Used: RevealQuotas.Used })
      if (!Quota) throw new AppError("REVEAL_LIMIT_REACHED", 429)
    }
    return { Phone: L.Phone }
  })
}

export async function BumpListing(Ctx: TCtx, ListingId: string) {
  const { TenantId, UserId } = Ctx
  return db.transaction(async (Tx) => {
    const [Own] = await Tx.select({ Id: Listings.Id }).from(Listings).where(and(eq(Listings.TenantId, TenantId), eq(Listings.Id, ListingId), eq(Listings.OwnerId, UserId)))
    if (!Own) throw new AppError("LISTING_NOT_FOUND", 404)
    const [Credit] = await Tx.update(ListingCredits).set({ Remaining: sql`${ListingCredits.Remaining} - 1` })
      .where(and(eq(ListingCredits.TenantId, TenantId), eq(ListingCredits.UserId, UserId), eq(ListingCredits.Kind, "Bump"), gte(ListingCredits.Remaining, 1)))
      .returning({ Remaining: ListingCredits.Remaining })
    if (!Credit) throw new AppError("NO_CREDITS", 409)
    const [Bumped] = await Tx.update(Listings).set({ BumpedAt: sql`now()` })
      .where(and(eq(Listings.TenantId, TenantId), eq(Listings.Id, ListingId), eq(Listings.OwnerId, UserId), eq(Listings.Status, "Live"),
        gt(Listings.ExpiresAt, sql`now()`), sql`${Listings.BumpedAt} < now() - interval '24 hours'`))
      .returning({ Id: Listings.Id })
    if (!Bumped) throw new AppError("BUMP_TOO_SOON", 409)
    return Credit
  })
}
```

Throwing rolls back the reveal row or the credit decrement in the same transaction, so a refused request costs nothing. `Today` is the Cairo date (`backend/data/time-zones.md`), so the quota resets at local midnight, not UTC.

Other stacks: the same conditional upsert and decrement; Redis counters only as a front-line rate limit, never as the quota of record.

## Verify

- [ ] `[M]` No public list or detail response contains `ContactPhone`.
- [ ] `[M]` An ad past `ExpiresAt` disappears from search with the expiry job stopped.
- [ ] `[S]` 31 reveals by one user in a Cairo day: 30 numbers, then `429`; repeating an earlier reveal is free.
- [ ] `[S]` Ten parallel bumps with one credit: one bump, `Remaining` = 0.
- [ ] `[A]` A dealer account cannot exceed its package slots under parallel publishes.

## Pitfalls

- **Phone number in the listing JSON, hidden by the app** → scraped in an afternoon → separate reveal endpoint with a quota.
- **Credit check in one request, decrement in another** → free bumps under parallel taps → one conditional update in the publishing transaction.
- **Expiry only by a nightly job** → expired ads visible for up to a day → filter by `now()` in the query.

## Related

`domains/marketplace/listing-moderation.md` · `domains/real-estate/property-listings.md` · `domains/marketplace/search-ranking.md` · `domains/content/ugc-moderation.md` · `security/scraping-bot-abuse.md` · `domains/messaging/in-app-chat.md` · `domains/egypt/arabic-text-search.md` · `domains/egypt/phone-numbers.md` · `backend/data/time-zones.md`
