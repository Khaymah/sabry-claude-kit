# POS promotions at the till

- **Situation:** offers applied at the cashier (عروض الكاشير): "3 for 100", mix and match across flavours, buy 2 get 1 across different lines, happy hour or weekend-only offers, branch-only offers, member prices when the customer gives his phone, savings printed on the receipt, an offer ending while the customer pays, a till that is offline when an offer starts, "the system gave the free item twice".
- **Skip when:** online-only automatic offers (`domains/commerce/promotions-pricing-rules.md` covers them and the shared rule model); typed coupon codes (`domains/billing/coupons.md`); a cashier's manual discount (`domains/retail/price-override-permissions.md`).
- **Decision:** the till uses the same versioned `Promotions` rows and the same pure evaluator as online, extended with branch, weekday and Cairo time-of-day conditions and basket-level kinds (multi-buy, mix-and-match, buy-X-get-Y across lines); the basket is re-evaluated in memory on every change at that change's time, the result is stored as per-line allocations spread over every qualifying unit in proportion to its price, and close keeps the evaluation made at the basket's last change, so an offer that ends while the customer pays still applies. Stacking, which units fill a bundle and member eligibility are the owner's rules; server evaluation, stored allocations and the tenant and branch filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Percent or fixed offers on items, one branch |
| Standard | Multi-buy and mix-and-match, branch and time windows, member offers, receipt savings, returns of promo items |
| Advanced | Hundreds of branches and campaigns, usage caps, offline tills, vendor-funded offers reported per supplier |

## Rules

### Minimum — always, never cut

- Rules are the `Promotions` rows of `domains/commerce/promotions-pricing-rules.md` (`PRIMARY KEY (TenantId, Id, Version)`, `StartsAt`/`EndsAt` from Cairo local dates with zone rules); a POS rule adds `Conditions.BranchIds`, `Conditions.Weekdays` and `Conditions.LocalTimeFrom`/`LocalTimeTo` evaluated in `Africa/Cairo`.
- The client never sends a discount or promotion id that is trusted; the server evaluates from the tenant's active rules for the till's branch.
- Each basket change stores the result as `OrderLineDiscounts (OrderLineId, PromotionId, PromotionVersion, AmountMinor)`, updates `OrderLines.DiscountMinor` and `TaxMinor` (`LineAmounts` of `domains/retail/pos-sale-flow.md`) and the order's `PricedAt`; close never re-evaluates at a later time.
- A basket-level discount (multi-buy, buy-X-get-Y) is allocated over every qualifying unit in proportion to its price, remainder on the last unit of each set, never put only on the "free" item, so a partial return refunds a fair share (`domains/retail/pos-returns-exchanges.md`).
- Integer piasters and basis points only; a line's discount never exceeds its gross.
- Admin input validated as in the online rules: windows, bps 1–10000, counts 1–100, `LocalTimeTo > LocalTimeFrom` → `400 VALIDATION_FAILED`.

### Standard — adds

- Kinds: `Percent`, `FixedOff`, `MultiBuy` (N units of a group for a bundle price), `BuyXGetY` (cheapest units free across lines), `MemberPrice` (requires a customer in a group, `domains/commerce/customer-groups.md`).
- Bundle filling default: most expensive qualifying units first (customer-favourable, predictable), whole sets only; the owner may choose cheapest-first.
- Weighed items take only `Percent` and per-kg `FixedOff`; they never count as units for multi-buy (`domains/retail/weighted-barcode-items.md`).
- Lines with a manual price override are excluded unless the owner says otherwise.
- Attaching or removing the customer re-evaluates the basket; a member price disappears from a basket whose customer is removed.
- Receipt prints each applied promotion's name and the total saving; the Z report shows promotion totals (`domains/retail/cashier-shift-z-report.md`).
- Active rules for a branch are cached per `(TenantId, BranchId, RulesVersion)` for 60 s; any edit bumps `RulesVersion`.

### Advanced — adds

- Usage caps consumed by a conditional increment at close (`"UsedCount" < "MaxUses"`); when exhausted the basket is re-evaluated and the cashier sees the new total before payment.
- Offline tills apply cached rules; the server accepts the device's allocations when that `RulesVersion` was valid at `DeviceTime` and flags the rest (`domains/restaurants/offline-pos.md`).
- Vendor-funded offers carry `FundedBy` so supplier claims are reported per promotion.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "3 for 100.00" on juices at 40.00, 38.00, 35.00 and 30.00 | One set of the three dearest (113.00 → 100.00); discount 13.00 spread 4.60, 4.37, 4.03; the 30.00 unit at full price |
| Same offer, customer returns the 38.00 juice | Refund 38.00 − 4.37 = 33.63; the others keep their paid shares |
| Buy 2 get 1 with three lines at 100, 80 and 50 | Discount 50.00 allocated over the three units by price, not 50.00 on one line |
| Weekend offer (Fri–Sat), basket scanned Thursday 23:58, last change 00:01 Friday | Evaluated at 00:01 Friday Cairo time: offer applies |
| Offer ends 22:00, last scan 21:59, payment at 22:03 | Close keeps the 21:59 evaluation; the offer applies |
| Branch-only offer scanned at another branch | Not applied; the branch condition uses the till's branch from the session |
| Member price, customer added after scanning | Basket re-evaluated; member price applied before payment |
| Body carries `DiscountMinor` or a promotion id | Ignored; another tenant's promotion id in an admin call → `404` |
| Data at 100×: 300-line basket, 500 active promotions | Rules loaded once per `RulesVersion`, indexed in memory by product and group; at most 5,000 qualifying units per group are expanded (more → `400 VALIDATION_FAILED`); each scan re-evaluates in under 10 ms; no query per line |
| Twice / parallel: two tills close baskets on a promotion with 1 use left | Conditional increment: one keeps the offer, the other is re-evaluated and gets `409 PRICE_CHANGED` with the new total |
| Twice / parallel: the same scan request retried | Idempotency key returns the first line; evaluation is pure, so the allocations are identical |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TUnitLine = { LineId: string; GroupIds: string[]; UnitPriceMinor: bigint; Quantity: number; IsWeighed: boolean; Overridden: boolean }
type TMultiBuy = { Id: string; Version: number; GroupId: string; Count: number; BundlePriceMinor: bigint }

export function ApplyMultiBuy(Lines: TUnitLine[], P: TMultiBuy) {
  const Eligible = Lines.filter((L) => L.GroupIds.includes(P.GroupId) && !L.IsWeighed && !L.Overridden)
  if (Eligible.reduce((N, L) => N + L.Quantity, 0) > 5_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "too_big", Params: { MaxUnits: 5_000 } }])
  const Units = Eligible
    .flatMap((L) => Array.from({ length: L.Quantity }, () => ({ LineId: L.LineId, Price: L.UnitPriceMinor })))
    .sort((A, B) => (B.Price > A.Price ? 1 : B.Price < A.Price ? -1 : A.LineId.localeCompare(B.LineId)))
  const PerLine = new Map<string, bigint>()
  for (let S = 0; S + P.Count <= Units.length; S += P.Count) {
    const Set = Units.slice(S, S + P.Count)
    const Sum = Set.reduce((T, U) => T + U.Price, 0n)
    const Discount = Sum > P.BundlePriceMinor ? Sum - P.BundlePriceMinor : 0n
    let Given = 0n
    Set.forEach((U, I) => {
      const Share = I === Set.length - 1 ? Discount - Given : (Discount * U.Price) / Sum
      Given += Share
      PerLine.set(U.LineId, (PerLine.get(U.LineId) ?? 0n) + Share)
    })
  }
  return [...PerLine].filter(([, A]) => A > 0n).map(([LineId, AmountMinor]) => ({ LineId, PromotionId: P.Id, PromotionVersion: P.Version, AmountMinor }))
}
```

The evaluator runs the online stages (`EvaluateItemPromotions`) first, then basket kinds such as `ApplyMultiBuy` on the reduced prices, and the caller writes `OrderLineDiscounts` and line amounts in the scan's transaction. Expanding units is bounded by the 5,000-unit cap per promotion group (500 lines × 9,999 pieces would otherwise be 5M objects); a wholesale-size basket above it is a B2B order, not a till basket.

Other stacks: keep the evaluator pure and shared by the till, the server and the storefront; never encode offers in SQL triggers.

## Verify

- [ ] `[M]` A forged discount in a scan or close request changes nothing.
- [ ] `[M]` "3 for 100" on 40/38/35/30 gives 1300 piasters of discount over the three dearest units, summing exactly.
- [ ] `[S]` Returning one unit of a set refunds its allocated paid share.
- [ ] `[S]` A Friday-only offer starts at 00:00 Cairo time in summer and winter.
- [ ] `[A]` 50 parallel closes on a 10-use promotion apply it exactly 10 times.

## Pitfalls

- **Discount on the free line only** → returns refund full price for paid items → spread over qualifying units.
- **Re-evaluating at payment time** → offer vanishes at the till after the customer saw it → keep the last-change evaluation.
- **Time windows compared in UTC** → happy hour shifts by two or three hours → Cairo local time with zone rules.
- **Bundle fill order from database order** → different totals on retries → explicit sort with tie-breaks.

## Related

`domains/commerce/promotions-pricing-rules.md` · `domains/retail/pos-sale-flow.md` · `domains/retail/pos-returns-exchanges.md` · `domains/commerce/customer-groups.md` · `domains/billing/coupons.md` · `backend/data/time-zones.md`
