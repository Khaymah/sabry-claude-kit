# Marketplace commissions

- **Situation:** the platform takes a percentage or a fixed fee from each sale: rate per category, special rate per vendor, promotional rates for a period, commission on discounted prices, on shipping or not, what happens to commission on refunds and cancellations, VAT on the commission, "the vendor statement doesn't match".
- **Skip when:** the platform charges vendors a flat subscription only and never takes a cut per sale (`domains/billing/subscriptions.md`).
- **Decision:** the commission rate is resolved once per order line at checkout from versioned rules (vendor + category override > vendor > category > default) and stored on the line with the rule id and the base it applied to; refunds reverse commission in proportion to the refunded share of that line, by ledger entries, never by recomputing from today's rules.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One default rate, maybe per category; stored per line |
| Standard | Vendor overrides, dated rates, discounts and refunds, VAT on commission, vendor statements |
| Advanced | Tiered rates by monthly volume, fixed fee plus percentage, minimum commission, category-specific base rules |

## Rules

### Minimum — always, never cut

- Rates are basis points (`1250` = 12.5%) and fixed fees are minor units (`backend/data/money.md`); no floats.
- Each order line stores `CommissionBps`, `CommissionFixedMinor`, `CommissionBaseMinor`, `CommissionMinor` and `CommissionRuleId` at checkout; changing a rule never changes an existing line.
- The commission base is the line's price after its vendor-funded discount share, excluding VAT, unless the owner states another base (`domains/marketplace/multi-vendor-orders.md` allocation); never the list price. A platform coupon with no `FundedBy` flag is platform-funded and does not lower the base (default when the owner has no rule).
- One rounding rule, in one function: half-up on each line, then sum (`backend/data/money.md`).
- Commission never exceeds the line's base: `CommissionMinor <= CommissionBaseMinor`, a `CHECK`.

### Standard — adds

- `CommissionRules(Id, VendorId?, CategoryId?, Bps, FixedMinor, ValidFrom, ValidTo)`; resolution order: vendor + category, vendor, category (nearest ancestor), platform default; overlapping validity for the same key is rejected by `EXCLUDE USING gist ("TenantId" WITH =, COALESCE("VendorId", '00000000-0000-0000-0000-000000000000') WITH =, COALESCE("CategoryId", '00000000-0000-0000-0000-000000000000') WITH =, tstzrange("ValidFrom", "ValidTo") WITH &&)` (needs `btree_gist`); on the bare nullable columns two default rules could overlap, because `NULL = NULL` is not true.
- Rule dates are compared at the order's placement time in `Africa/Cairo`; a promotional rate that ends "on the 31st" ends at the end of that Cairo day.
- Shipping: no commission on shipping fees unless the owner says so; stored as a separate decision on the rule (`AppliesToShipping`).
- Discounts: platform-funded discounts do not lower the vendor's commission base (the platform pays them); vendor-funded ones do. The base rule reads `FundedBy` from the allocation, treating a missing flag as platform-funded.
- Refund or cancellation of part of a line: reverse commission = line commission × refunded units ÷ units, by cumulative shares so full refunds reverse exactly the stored commission (same rounding as `domains/commerce/returns.md`).
- Commission and its reversals are vendor ledger entries (`Kind = 'Commission'`, negative for the vendor) referencing the line (`domains/marketplace/vendor-payouts.md`).
- VAT on commission (when the platform is VAT-registered; rate from the dated table in `domains/billing/vat-egypt.md`, confirmed with the owner's accountant) is its own line on the vendor's monthly commission invoice, not mixed into the commission amount.
- Rule changes are audited with before and after (`backend/data/audit-log.md`); only finance roles edit rules, checked on the server; inputs bounded (`Bps` 0–10,000, `FixedMinor` 0 to 10^9, `ValidFrom < ValidTo`).
- Vendors read only their own lines, ledger and statements: `VendorId` comes from the session and sits in every query's `WHERE` with `TenantId`; another vendor's statement id → 404.
- Checkout loads only the candidate rules (`VendorId IN (vendor, null)` and `CategoryId IN (path, null)`, valid at the time) with one indexed query per order, never the whole rules table.

### Advanced — adds

- Tiered by volume: the tier is decided by the vendor's sales in the previous closed month, frozen for the current month; never retroactive inside a month unless the owner asks for a month-end true-up entry.
- Minimum commission per line (e.g. 2.00 EGP): applied after the percentage, still capped by the base.
- Payment processing fee passed to the vendor is a separate entry, not hidden in the rate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rate changed from 10% to 12% today; order placed yesterday refunded today | Reversal uses the stored 10% line commission, not 12% |
| Line 3 units, base 100.00, 12.5% → commission 12.50; refund 1 unit | Reverse 4.16 (cumulative share floor), then 4.17, then 4.17 on the last; total reversed 12.50 exactly |
| 100% platform coupon on a line | Base stays the pre-discount paid price for platform-funded coupons; vendor still earns; platform bears the cost |
| Vendor-funded 100% discount | Base zero → commission zero; `LineCommission` caps the fixed fee at the base, and the `CHECK` rejects any path that doesn't |
| Product moved to another category after the sale | Stored rule on the line unchanged; only new orders use the new category's rate |
| Two rules overlapping for the same vendor and category | Second insert rejected by the exclusion constraint: `409 RULE_OVERLAP` (default code; keep the project's) |
| Promotional rate valid until 2026-12-31, order at 23:30 Cairo on the 31st | Promotional rate applies; at 00:00 on 2027-01-01 Cairo the next rule applies |
| Old lines created before commissions were stored | Backfilled once from the rule valid at their placement time, recorded as a migration with a report; never computed on the fly |
| Vendor A requests `/statements/:id` belonging to vendor B | `404`; the lookup carries `TenantId` and the session's `VendorId` |
| Data at 100×: 50M order lines, 20k vendors | Commission read from the stored column; statements aggregate the ledger on index `(TenantId, VendorId, CreatedAt)` for one month's range, closed months read from a monthly summary row; rules read by `(TenantId, VendorId, CategoryId, ValidFrom)`; never re-resolve rules |
| Twice / parallel: a refund webhook arrives twice for the same line | Reversal entry has unique `(TenantId, RefundAllocationId, Kind)`; the second is a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ResolveRule(Rules: TCommissionRule[], VendorId: string, CategoryPath: string[], At: Date) {
  const Valid = Rules.filter((R) => R.ValidFrom <= At && (!R.ValidTo || At < R.ValidTo))
  for (const CategoryId of CategoryPath) {
    const Hit = Valid.find((R) => R.VendorId === VendorId && R.CategoryId === CategoryId)
    if (Hit) return Hit
  }
  const VendorRule = Valid.find((R) => R.VendorId === VendorId && !R.CategoryId)
  if (VendorRule) return VendorRule
  for (const CategoryId of CategoryPath) {
    const Hit = Valid.find((R) => !R.VendorId && R.CategoryId === CategoryId)
    if (Hit) return Hit
  }
  const Default = Valid.find((R) => !R.VendorId && !R.CategoryId)
  if (!Default) throw new AppError("COMMISSION_RULE_MISSING", 500)
  return Default
}

export function LineCommission(Rule: TCommissionRule, BaseMinor: bigint) {
  const Pct = (BaseMinor * BigInt(Rule.Bps) + 5_000n) / 10_000n
  const Raw = Pct + Rule.FixedMinor
  return { CommissionBaseMinor: BaseMinor, CommissionMinor: Raw > BaseMinor ? BaseMinor : Raw, CommissionRuleId: Rule.Id, CommissionBps: Rule.Bps }
}

export function CommissionReversal(Line: { Quantity: number; CommissionMinor: bigint }, RefundedBefore: number, Units: number) {
  const Upto = (N: number) => (Line.CommissionMinor * BigInt(N)) / BigInt(Line.Quantity)
  return Upto(RefundedBefore + Units) - Upto(RefundedBefore)
}
```

`CategoryPath` runs from the product's category up to the root, so the nearest ancestor wins. `ValidTo` is the exclusive end instant computed from the Cairo date.

Other stacks: pure functions; any language with integers.

## Verify

- [ ] `[M]` Editing a rule leaves every existing line's `CommissionMinor` unchanged.
- [ ] `[M]` No float arithmetic on commission (`grep` for `* 0.`, `parseFloat` on rates).
- [ ] `[S]` Refunding all units of a line one by one reverses exactly the stored commission.
- [ ] `[S]` Vendor + category rule beats vendor rule beats category rule beats default.
- [ ] `[A]` A vendor crossing a tier mid-month keeps the month's frozen rate.

## Pitfalls

- **Commission computed at payout time from current rules** → statements change retroactively → store per line.
- **Commission on the list price** → vendor charged on money nobody paid → paid base after discount.
- **Reversing at today's rate** → platform keeps or loses the difference on every refund → stored commission share.

## Related

`domains/marketplace/multi-vendor-orders.md` · `domains/marketplace/vendor-payouts.md` · `domains/commerce/returns.md` · `domains/billing/vat-egypt.md` · `backend/data/money.md` · `backend/data/audit-log.md` · `backend/data/time-zones.md`
