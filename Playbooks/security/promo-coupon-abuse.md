# Promo and coupon abuse

- **Situation:** "WELCOME50 used by the same person with 20 emails", an influencer code leaked to a deals site, guessing codes, meeting the minimum order then removing items, returning the items that unlocked the discount, buying gift cards with a discount, staff creating 100% codes for friends, a campaign that cost ten times its budget, "الكوبون اتستخدم اكتر من مرة".
- **Skip when:** there are no discounts. Coupon mechanics (atomic redemption, per-invoice uniqueness, math, VAT): `domains/billing/coupons.md`; automatic offers and stacking order: `domains/commerce/promotions-pricing-rules.md`; referral fraud: `domains/growth/referrals-affiliates.md`.
- **Decision:** a discount is decided at place-order on the final cart, never kept from an earlier "apply"; once-per-customer rules are keyed to the strongest real identity (verified phone, card fingerprint) rather than the account; every campaign has both a use limit and a money budget consumed atomically; private offers are single-use codes bound to one customer; stored-value items (gift cards, wallet top-ups) are never discountable. Limits, budgets and codes are defaults the owner confirms; server-side evaluation and atomic consumption stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any public code: re-evaluation at place-order, apply rate limits, stored-value exclusion |
| Standard | Real campaigns: identity-keyed limits, money budgets, approval for big codes, return rules |
| Advanced | Large or paid campaigns: linked-account detection, unique code batches per channel, abuse review |

## Rules

### Minimum — always, never cut

- "Apply coupon" only previews. Place-order re-evaluates eligibility, minimum order, dates and limits on the final cart inside the order transaction; a code no longer applicable is `409 COUPON_NOT_APPLICABLE` and the client asks the user to confirm the new total.
- Apply attempts are rate limited per user and per IP (default 30 per 10 minutes, `backend/reliability/rate-limit.md`); unknown and other tenants' codes are the same `404 COUPON_NOT_FOUND`.
- Gift cards, wallet top-ups and store credit are excluded from the eligible subtotal of every discount.
- The discount is allocated across eligible lines (`domains/billing/coupons.md`), so returns and refunds remove exactly the returned lines' share.
- Cancelling an unpaid order releases its redemption (row deleted, counters decremented) in the same transaction as the cancellation.

### Standard — adds

- Once-per-customer and new-customer codes key on an `IdentityKey`: the verified phone (`NormalizePhone`, `domains/egypt/phone-numbers.md`), else the card fingerprint from the provider; unique `(TenantId, CouponId, IdentityKey)`. Without a verified phone, such codes need verification first: `409 COUPON_REQUIRES_VERIFIED_PHONE`.
- "New customer" means no earlier paid order for that identity key, not a new account.
- Each campaign has `MaxRedemptions` and `BudgetMinor`; redemption consumes both in one conditional update; alert at 80% of the budget.
- Private and influencer offers: per-channel codes with their own caps; one-to-one offers are unique codes of 10+ characters (alphabet without `0/O/1/I`) bound to `CustomerId`.
- Codes above a percentage (default 30%) or a fixed amount need a second staff approval; creation, edits and use are audited and reported per staff member (`backend/data/audit-log.md`).
- Threshold discounts on returns: by default the refund deducts the returned lines' allocated share; if the owner wants clawback when the remainder falls under the minimum, the refund deducts the whole discount and says so on the return.

### Advanced — adds

- Linked identities share once-per-customer limits; matches go to review. The one kit-wide check is `IsLinkedParty(TenantId, UserId, VendorId)` below: keyed hashes of verified phone, card fingerprint, `Device` cookie and payout account in `IdentitySignals`, written when each is verified or first used. Marketplace files (auctions, bookings, buyer protection, escrow, ads) call this same function.
- Codes for paid channels are pre-generated batches (`ON CONFLICT DO NOTHING` on insert), so a leak burns one batch, not the campaign.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `WELCOME50` placed by a fifth account with the same verified phone | `409 COUPON_ALREADY_USED` from the unique `(TenantId, CouponId, IdentityKey)` |
| Once-per-customer code on an account with no verified phone | `409 COUPON_REQUIRES_VERIFIED_PHONE`; the order is not placed with the discount |
| Influencer code posted publicly: 10,000 attempts in an hour | Stops at `MaxRedemptions` or `BudgetMinor`, whichever first; `409 COUPON_UNAVAILABLE`; alert at 80% |
| Script tries 500 random codes | `429 RATE_LIMITED` after 30 attempts; every miss is `404 COUPON_NOT_FOUND` |
| Minimum 1,000 EGP met, items removed to 300 EGP before paying | Place-order: `409 COUPON_NOT_APPLICABLE`; nothing redeemed |
| Cart with a 500 EGP gift card and a 20% code | The gift card line is outside the eligible subtotal; discount on the other lines only |
| Return of 700 EGP of a 1,000 EGP order that had 200 EGP off | Refund 560 EGP (proportional share); with the owner's clawback rule, 500 EGP and the return says why |
| Staff creates a 100% code | Stored as `PendingApproval`; usable only after another staff member approves |
| Cross-tenant: tenant B's code typed in tenant A's store | `404 COUPON_NOT_FOUND` |
| Old rows: redemptions before identity keys existed | Backfilled from the customer's verified phone where present; others keep account-level uniqueness |
| Data at 100×: 5,000 redemptions a minute on one campaign | One conditional update on the coupon row and one unique insert per order; if the row is hot, pre-generated unique codes spread the load |
| Twice / parallel: the same person places two orders at once with a once-per-customer code | Unique `(TenantId, CouponId, IdentityKey)`: one order commits; the other gets `409 COUPON_ALREADY_USED` and its transaction rolls back |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RedeemAtPlaceOrder(Tx: TTx, TenantId: string, OrderId: string, CouponId: string, IdentityKey: string, DiscountMinor: bigint) {
  const [Coupon] = await Tx.update(Coupons)
    .set({
      RedeemedCount: sql`${Coupons.RedeemedCount} + 1`,
      DiscountUsedMinor: sql`${Coupons.DiscountUsedMinor} + ${DiscountMinor}`,
    })
    .where(and(eq(Coupons.TenantId, TenantId), eq(Coupons.Id, CouponId), eq(Coupons.Status, "Active"),
      or(isNull(Coupons.MaxRedemptions), lt(Coupons.RedeemedCount, Coupons.MaxRedemptions)),
      or(isNull(Coupons.BudgetMinor), sql`${Coupons.DiscountUsedMinor} + ${DiscountMinor} <= ${Coupons.BudgetMinor}`),
      or(isNull(Coupons.ExpiresAt), gt(Coupons.ExpiresAt, sql`now()`))))
    .returning({ Id: Coupons.Id, PerIdentity: Coupons.PerIdentity, BudgetMinor: Coupons.BudgetMinor, DiscountUsedMinor: Coupons.DiscountUsedMinor })
  if (!Coupon) throw new AppError("COUPON_UNAVAILABLE", 409)
  const [Redemption] = await Tx.insert(CouponRedemptions)
    .values({ TenantId, CouponId, OrderId, IdentityKey, DiscountMinor, PerIdentity: Coupon.PerIdentity })
    .onConflictDoNothing({ target: [CouponRedemptions.TenantId, CouponRedemptions.CouponId, CouponRedemptions.IdentityKey], where: sql`"PerIdentity" = true` })
    .returning({ Id: CouponRedemptions.Id })
  if (!Redemption) throw new AppError("COUPON_ALREADY_USED", 409)
  if (Coupon.BudgetMinor && Coupon.DiscountUsedMinor * 10n >= Coupon.BudgetMinor * 8n) {
    await Enqueue(Tx, TenantId, "Coupons.BudgetAlert", { CouponId }, `coupon-budget-${CouponId}`)
  }
}

export async function IsLinkedParty(TenantId: string, UserId: string, VendorId: string) {
  const Rows = await db.execute(sql`
    SELECT 1 FROM "IdentitySignals" A
    JOIN "IdentitySignals" B ON B."TenantId" = A."TenantId" AND B."Kind" = A."Kind" AND B."ValueHash" = A."ValueHash"
    WHERE A."TenantId" = ${TenantId} AND A."PartyType" = 'User' AND A."PartyId" = ${UserId}
      AND ((B."PartyType" = 'Vendor' AND B."PartyId" = ${VendorId})
        OR (B."PartyType" = 'User' AND B."PartyId" IN (SELECT "UserId" FROM "VendorUsers" WHERE "TenantId" = ${TenantId} AND "VendorId" = ${VendorId})))
    LIMIT 1`)
  return Rows.length > 0
}

export async function LinkedVendorIds(TenantId: string, VendorId: string) {
  const Rows = await db.execute<{ VendorId: string }>(sql`
    WITH "Mine" AS (
      SELECT "Kind", "ValueHash" FROM "IdentitySignals"
      WHERE "TenantId" = ${TenantId} AND (("PartyType" = 'Vendor' AND "PartyId" = ${VendorId})
        OR ("PartyType" = 'User' AND "PartyId" IN (SELECT "UserId" FROM "VendorUsers" WHERE "TenantId" = ${TenantId} AND "VendorId" = ${VendorId}))))
    SELECT DISTINCT COALESCE(VU."VendorId", B."PartyId") AS "VendorId"
    FROM "Mine" M
    JOIN "IdentitySignals" B ON B."TenantId" = ${TenantId} AND B."Kind" = M."Kind" AND B."ValueHash" = M."ValueHash"
    LEFT JOIN "VendorUsers" VU ON B."PartyType" = 'User' AND VU."TenantId" = ${TenantId} AND VU."UserId" = B."PartyId"
    WHERE (B."PartyType" = 'Vendor' OR VU."VendorId" IS NOT NULL) AND COALESCE(VU."VendorId", B."PartyId") <> ${VendorId}
    LIMIT 100`)
  return Rows.map((R) => R.VendorId)
}
```

`DiscountMinor` is computed by the pricing function from the final cart's eligible lines inside the same transaction. Throwing rolls back the whole order, including the counter increments. The unique index is partial: `UNIQUE ("TenantId", "CouponId", "IdentityKey") WHERE "PerIdentity" = true`, and the conflict target repeats that predicate so Postgres can use it as the arbiter; other coupons use the per-invoice unique from `domains/billing/coupons.md`. The alert job deduplicates per coupon. `Coupons` and `CouponRedemptions` are the tables of `domains/billing/coupons.md`; `Status`, `BudgetMinor`, `DiscountUsedMinor`, `PerIdentity`, `TenantId`, `OrderId` and `IdentityKey` are the columns this file adds. Both functions were run on PostgreSQL 16: 10 parallel orders with one identity → 1 redemption; 50 parallel orders of 150 EGP on a 1,000 EGP budget → 6 redemptions, 900 EGP used.

`IdentitySignals (TenantId, PartyType, PartyId, Kind, ValueHash)` has its primary key in that order and an index `("TenantId", "Kind", "ValueHash")`; `ValueHash` is the keyed hash of `security/personal-data.md`, so no raw phone or card data sits there. A user who is one of the vendor's own `VendorUsers` counts as linked. The query is two index scans whatever the table size. `LinkedVendorIds` is the vendor-to-vendor form (RFQ bids, `domains/marketplace/rfq-b2b.md`): other vendors sharing a hash with the vendor or one of its users, at most 100, never across tenants. Ran on PostgreSQL 16: a shared tax hash and a shared user phone each link; a plain customer with the same phone and a vendor of another tenant do not.

Other stacks: the same conditional update and unique insert in Prisma (`updateMany` + `count`, `createMany` with `skipDuplicates`) or Laravel query builder.

## Verify

- [ ] `[M]` Removing items below the minimum after applying makes place-order return 409.
- [ ] `[M]` A gift card in the cart is never discounted.
- [ ] `[S]` Two accounts with the same verified phone cannot both use a once-per-customer code.
- [ ] `[S]` A campaign with a 1,000 EGP budget stops at 1,000 EGP under a parallel test of 50 orders.
- [ ] `[S]` A 100% code cannot be used before a second staff member approves it.
- [ ] `[A]` A linked-identity match moves the redemption to review.

## Pitfalls

- **Keeping the discount computed at "apply" time** → minimum-order and date rules bypassed → re-evaluate at place-order.
- **"New customer" = new account** → unlimited welcome discounts → identity key from verified phone or card.
- **Use limit without a money budget** → a fixed-amount code on big carts blows the campaign → `BudgetMinor` consumed atomically.

## Related

`domains/billing/coupons.md` · `domains/commerce/promotions-pricing-rules.md` · `domains/growth/referrals-affiliates.md` · `domains/commerce/returns.md` · `security/business-logic-abuse.md` · `security/race-condition-exploits.md`
