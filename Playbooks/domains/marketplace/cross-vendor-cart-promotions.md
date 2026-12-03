# Cross-vendor cart promotions

- **Situation:** marketplace-wide offers that span vendors: "spend 1,000 EGP on the store, get 100 off", "10% off electronics from all sellers", White Friday campaigns that vendors join and co-fund, free shipping on the whole cart, a bundle of a phone from vendor A and a case from vendor B, who pays for the discount, what the vendor earns, returning part of a discounted cart, vendors raising prices the day before the sale, vendors buying their own products to collect the platform's discount.
- **Skip when:** a single-seller store (`domains/commerce/promotions-pricing-rules.md`); a vendor's own coupon on its own items only (a vendor-funded line discount in `domains/marketplace/multi-vendor-orders.md`). Code abuse, stacking and budgets in general are `security/promo-coupon-abuse.md`.
- **Decision:** a cross-vendor discount is computed once at place-order on the final cart, allocated to eligible lines across vendor orders by subtotal (vendors and lines in a fixed order, remainder on the last), and each line stores its share split into `VendorFundedMinor` (the vendor's opt-in funding rate) and `PlatformFundedMinor`; the vendor's earnings and commission base drop only by its own funded part, the platform-funded part is paid to the vendor through the normal ledger after delivery, and a return that leaves the kept lines below the campaign's threshold claws back their discount from the refund. Funding rates, clawback, reference-price rules and codes are the owner's settings, and names and codes the project already uses win; stored allocations and the linked-party exclusion are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One platform-funded cart discount, allocated and stored per line |
| Standard | Vendor opt-in co-funding, eligibility by category or vendor, threshold clawback on returns, reference-price check, campaign budgets, linked-party exclusion |
| Advanced | Cross-vendor bundles, tiered thresholds, platform-funded free shipping per vendor parcel, campaign settlement reports |

## Rules

### Minimum — always, never cut

- Evaluated on the server at place-order (`domains/commerce/promotions-pricing-rules.md` order of evaluation), never kept from the cart page; the result is stored per order line as `PromotionId`, `PromotionVersion`, `DiscountMinor`, `VendorFundedMinor`, `PlatformFundedMinor` with `CHECK ("VendorFundedMinor" + "PlatformFundedMinor" = "DiscountMinor")`.
- Allocation: eligible lines sorted by `(VendorId, LineId)`, weights = line subtotal, `AllocateProportional` (`multi-vendor-orders.md`), remainder on the last line; the discount is capped at the eligible subtotal; sums are checked in the checkout transaction.
- Vendor money: the line's `CommissionBaseMinor` = paid price + `PlatformFundedMinor` (price after vendor-funded discount only), and the vendor's `Sale` entry is that base (`domains/marketplace/commissions.md`, `domains/marketplace/vendor-payouts.md`); a missing funding flag means platform-funded.
- Refunds use the line's stored paid share; a cancellation or return never re-runs the promotion.
- Promotions are tenant data; a vendor sees its own participation and its lines' funded amounts only; another vendor's campaign enrolment → `404`.

### Standard — adds

- Vendors join a campaign with `CampaignEnrolments(TenantId, CampaignId, VendorId, FundingBps, EnrolledAt, LeftAt)` unique `(TenantId, CampaignId, VendorId)`; the rate valid at place-order is stored through the line split; leaving affects only later orders.
- Vendor-funded part per line = `floor(Share × FundingBps ÷ 10,000)`, platform part = the rest, so rounding always favours the vendor.
- Reference price: a vendor's line is eligible only if its price at place-order ≤ its lowest price in the 30 days before the campaign start (`ListingPriceHistory`); a raise after enrolment drops the line from the campaign, shown to the vendor.
- Linked party: lines of a vendor linked to the buyer (`IsLinkedParty`: shared verified phone, card fingerprint, device or payout bank account) are not eligible for platform-funded discounts; a vendor ordering its own products cannot extract the platform's money.
- Budget: the campaign's `BudgetMinor` counts only platform-funded money, consumed in the checkout transaction by a guarded relative update (`"SpentMinor" + $platformPart <= "BudgetMinor"`); exhausted → the promotion no longer applies and checkout shows the new total before payment (`security/promo-coupon-abuse.md`).
- Threshold clawback on return (default on; owner may disable): if the kept eligible subtotal falls below the threshold, the refund of the returned lines is reduced by the discount allocated to the kept lines, capped at that refund; the return screen shows it before the buyer confirms; the vendor-funded and platform-funded parts are reversed in the same proportions.
- Campaign settlement report per vendor: lines, vendor-funded, platform-funded, reversals, built from stored line columns.

### Advanced — adds

- Cross-vendor bundle: the bundle discount is allocated to its lines; cancelling one bundle line refunds its paid share and claws the bundle discount from the remaining lines' next refund or, if none, from this one, per the bundle rule.
- Platform-funded free shipping: each vendor parcel's `ShippingFundedBy = Platform` (`domains/marketplace/multi-vendor-shipping.md`); the vendor's shipping earnings are unchanged.
- Tiered thresholds (spend 1,000 → 100, 2,000 → 250) pick the highest tier reached on the eligible subtotal; clawback recomputes the tier for the kept lines.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 100.00 off a 1,000.00 cart: vendor A lines 400.00 + 200.00, vendor B lines 300.00 + 100.00 | Shares 40.00, 20.00, 30.00, 10.00 (A 60.00, B 40.00); any remainder from flooring lands on the last line by `(VendorId, LineId)`; total 100.00 exactly |
| Vendor A funds 50%, share 33.33 on a line | Vendor-funded 16.66, platform 16.67; A's commission base is the line paid price + 16.67 |
| Buyer returns B's 400.00 part, kept A 600.00 below the 1,000.00 threshold | Refund for B = B's paid 360.00 − A's discount 60.00 = 300.00; shown before confirm |
| Vendor raised a price from 800.00 to 950.00 a week before the campaign | Line not eligible (above the 30-day low); vendor sees why |
| Vendor's second account buys its own products during the sale | Lines not eligible for the platform-funded part; order placed at full price unless the owner blocks it |
| Campaign budget has 50.00 left, cart's platform part is 80.00 | Guarded update fails; the promotion does not apply; buyer sees the new total before paying |
| Vendor leaves the campaign at 14:00 | Orders placed before keep their stored split; later orders exclude its lines |
| Vendor B requests vendor A's enrolment | `404 ENROLMENT_NOT_FOUND` |
| Data at 100×: 5,000 vendors in a campaign, 2,000 checkouts a minute | Eligibility reads enrolments for the cart's vendors only (`(TenantId, CampaignId, VendorId)`) and price history by `(ListingId, ChangedAt)` for the cart's listings; budget hot row split into 16 buckets if p95 suffers (`backend/data/concurrency.md`) |
| Twice / parallel: checkout double-submitted | Idempotency on the cart id: one order, one budget consumption |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AllocateCampaignDiscount(DiscountMinor: bigint, Lines: TPromoLine[], FundingBps: Map<string, bigint>) {
  const Eligible = Lines.filter((L) => L.Eligible).sort((A, B) => A.VendorId.localeCompare(B.VendorId) || A.LineId.localeCompare(B.LineId))
  const Weights = Eligible.map((L) => L.UnitPriceMinor * BigInt(L.Quantity))
  const Total = Weights.reduce((A, B) => A + B, 0n)
  const Discount = DiscountMinor > Total ? Total : DiscountMinor
  const Shares = Total === 0n ? Weights.map(() => 0n) : AllocateProportional(Discount, Weights)
  return Eligible.map((L, I) => {
    const VendorFundedMinor = (Shares[I] * (FundingBps.get(L.VendorId) ?? 0n)) / 10_000n
    return { LineId: L.LineId, VendorId: L.VendorId, DiscountMinor: Shares[I], VendorFundedMinor, PlatformFundedMinor: Shares[I] - VendorFundedMinor }
  })
}

export function RefundAfterClawback(ReturnedPaidMinor: bigint, KeptEligibleSubtotalMinor: bigint, ThresholdMinor: bigint, KeptDiscountMinor: bigint) {
  if (ReturnedPaidMinor < 0n || KeptDiscountMinor < 0n) throw new AppError("VALIDATION_FAILED", 400)
  if (KeptEligibleSubtotalMinor >= ThresholdMinor) return { RefundMinor: ReturnedPaidMinor, ClawbackMinor: 0n }
  const ClawbackMinor = KeptDiscountMinor < ReturnedPaidMinor ? KeptDiscountMinor : ReturnedPaidMinor
  return { RefundMinor: ReturnedPaidMinor - ClawbackMinor, ClawbackMinor }
}
```

`AllocateProportional` floors each part and puts the remainder on the last line. The clawback amount is stored on the refund row with the promotion id, and the kept lines' `VendorFundedMinor` and `PlatformFundedMinor` are reversed in the same proportions as the stored split, so the vendor's earnings and the campaign budget move back exactly. Eligibility (`Eligible`) is decided before this function: category, enrolment, reference price and linked party.

Other stacks: pure functions with integers; any language.

## Verify

- [ ] `[M]` For every checkout in the suite, line discounts sum exactly to the order discount and each line's funded parts sum to its share.
- [ ] `[M]` A platform-funded discount leaves the vendor's `Sale` entry and commission base unchanged.
- [ ] `[S]` Returning the part that breaks the threshold reduces the refund by exactly the kept lines' discount.
- [ ] `[S]` A linked vendor's lines get no platform-funded share.
- [ ] `[A]` A campaign's settlement report equals the sum of its stored line splits minus reversals.

## Pitfalls

- **Discount split recomputed on return from today's cart** → refunds that differ from what was charged → stored line shares.
- **Platform discount lowering the vendor's earnings** → vendors pay for the platform's campaign without agreeing → split funding per line.
- **No reference-price check** → "50% off" on a price doubled yesterday, a consumer-protection problem → 30-day low.

## Related

`domains/commerce/promotions-pricing-rules.md` · `domains/marketplace/multi-vendor-orders.md` · `domains/marketplace/commissions.md` · `domains/marketplace/vendor-payouts.md` · `domains/marketplace/multi-vendor-shipping.md` · `security/promo-coupon-abuse.md` · `domains/commerce/returns.md` · `backend/data/money.md`
