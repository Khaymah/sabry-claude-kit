# Buyer protection guarantee

- **Situation:** the marketplace promises buyers their money back when an order never arrives or is not as described ("ضمان استرجاع الفلوس", "Buyer Protection", A-to-Z guarantee): who is covered, for how long, up to how much, the platform paying when the vendor disappeared or has no balance, recovering it from the vendor, buyers who claim on everything, a vendor and a buyer working together to drain the platform, "I paid the seller by InstaPay, are you going to refund me?".
- **Skip when:** no guarantee is promised and complaints are plain returns (`domains/commerce/returns.md`). The claim workflow itself (states, evidence, deadlines, holds) is `domains/marketplace/disputes.md`; this file decides eligibility, who funds the refund and how the platform limits its loss.
- **Decision:** protection is a dated policy snapshotted on each vendor order at checkout (`ProtectionPolicyId`, `ProtectedUntil`, `ProtectionCapMinor`), and covers only money paid through the platform; an approved claim refunds the buyer at once from the one refund path even when the vendor cannot pay, and the same amount is debited from the vendor ledger as a recovery that may go negative, so the platform's loss is only what stays unrecovered and becomes an explicit write-off. Vendor holding days are never shorter than the protection window. Windows, caps, exclusions and codes are the owner's policy data, and names and codes the project already uses win; snapshotting, on-platform-only coverage and the ledger trail are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One policy, claims through disputes, platform refunds, vendor debited |
| Standard | Dated policies per category, caps, eligibility checks, buyer abuse limits, linked-party review, write-offs |
| Advanced | Loss reserve accrued per sale, buyer protection fee, per-vendor risk reserves, insurer reporting |

## Rules

### Minimum — always, never cut

- `ProtectionPolicies(Id, TenantId, CategoryId, WindowDays, CapMinor, ClaimTypes, ValidFrom, ValidTo)` effective-dated (`backend/data/effective-dating.md`); checkout stores on each vendor order `ProtectionPolicyId`, `ProtectedUntil` (the start of the Cairo day after delivery date + `WindowDays`, or after the latest promised date + `WindowDays` for non-delivery, as a `timestamptz`, compared with `now() <`) and `ProtectionCapMinor = LEAST(vendor order total, policy cap)`. A later policy change never touches existing orders.
- Covered only when the vendor order was paid through the platform (card, wallet, instalments, or COD collected by the platform's courier). Paying a seller directly (InstaPay, cash at a meeting, a link sent in chat) is not covered, and checkout, chat warnings and the claim form say so.
- Eligibility is decided on the server at claim open: the buyer of that order (`CustomerId` from the session), inside `ProtectedUntil` by the database clock, a claim type the policy covers, amount ≤ what is still refundable and ≤ `ProtectionCapMinor`; failures return a specific code (`409 PROTECTION_WINDOW_CLOSED`, `409 NOT_COVERED_OFF_PLATFORM`, `409 AMOUNT_EXCEEDS_REFUNDABLE`), never a silent refusal.
- An approved claim pays the buyer through `CreateRefund` (`domains/billing/refunds.md`) whatever the vendor's balance, and writes a `ProtectionRecovery` entry (vendor's share, commission share reversed as in `domains/marketplace/commissions.md`) in `VendorLedgerEntries`, unique `(TenantId, ReferenceType, ReferenceId, Kind)` on the dispute id.
- Vendor `HoldingDays` (`domains/marketplace/vendor-payouts.md`) ≥ the longest protection window of its categories, so a vendor cannot be paid out before its buyers can claim; a configuration that breaks this is rejected on save.
- Another buyer's or tenant's order id → `404 ORDER_NOT_FOUND`; claim notes and evidence bounded as in `disputes.md`.

### Standard — adds

- A vendor whose recovery stays negative past 60 days goes to collection (`vendor-payouts.md`); what is finally unrecoverable is a write-off journal to a `ProtectionLoss` expense account approved by finance (`domains/accounting/journal-entries.md`), never an edit of the vendor ledger.
- Buyer abuse limits: claim rate per buyer over 365 days (claims ÷ delivered orders) and absolute count; at or above either threshold (default 3 earlier claims in 365 days, or 20% of delivered orders) the claim is not refused but routed to manual review with proof of delivery attached (`domains/logistics/proof-of-delivery.md`); identities are the strongest available (verified phone, card fingerprint), as in `security/promo-coupon-abuse.md`.
- "Not as described" pays after the return is scanned by the courier (`domains/logistics/reverse-logistics.md`), unless the item is low value (policy: under 200.00) and the owner allows refund without return.
- Linked buyer and vendor (`IsLinkedParty`: shared verified phone, card fingerprint, device or payout bank account) → the claim goes to review and the vendor's payouts are held for the amount; collusion is when a vendor ships nothing, gets paid, and a partner claims against the platform.
- Excluded categories and items (vehicles, real estate, services delivered off-platform, gift cards) are policy rows, shown on the product page.
- Statement for finance per month: claims paid, recovered from vendors, written off, by category and vendor.

### Advanced — adds

- Loss reserve: a percentage of each protected sale accrued to a reserve account; claims beyond recovery consume it; the rate is reviewed quarterly against actual losses.
- Buyer protection fee (a separate line paid by the buyer, its own VAT per `domains/billing/vat-egypt.md`) for consumer-to-consumer marketplaces.
- Risky vendors (new, high defect rate) carry a rolling reserve (`vendor-payouts.md` Advanced) sized to their open protection exposure.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Delivered 2026-12-01, window 30 days, claim on 2026-12-31 at 23:50 Cairo | Eligible: `ProtectedUntil` is the end of 2026-12-31 in Cairo |
| Claim one minute after `ProtectedUntil` | `409 PROTECTION_WINDOW_CLOSED`; the buyer can still contact the vendor |
| Buyer paid the vendor by InstaPay after a chat | `409 NOT_COVERED_OFF_PLATFORM`; the chat warning about off-platform payment is logged |
| Approved claim of 1,200.00 on a line with 10% commission, vendor available balance 200.00 | Buyer refunded 1,200.00 at once; recovery 1,080.00 (120.00 commission reversed); vendor balance −880.00; netted from later releases |
| Vendor closed with −1,000.00 for 60 days | Collection case; after finance approval, a `ProtectionLoss` journal of the unrecovered amount; the vendor ledger keeps its history |
| Policy cap lowered from 20,000.00 to 10,000.00 yesterday | Orders placed before keep their snapshot cap; only new orders use 10,000.00 |
| Buyer with 5 claims in 40 delivered orders | Claim accepted for review, not auto-approved; proof of delivery attached |
| Buyer B opens a claim on buyer A's order id | `404 ORDER_NOT_FOUND` |
| Data at 100×: 300k claims a year, 10M protected orders | Eligibility reads one vendor order by primary key; buyer claim rate from `Disputes` index `(TenantId, BuyerId, OpenedAt)` bounded to 365 days; monthly finance statement from ledger kinds on `(TenantId, Kind, CreatedAt)` |
| Twice / parallel: claim approved twice by two staff | Guarded dispute resolution (`disputes.md`) and the unique recovery entry: one refund, one recovery |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CheckProtection(Ctx: TCtx, VendorOrderId: string, ClaimMinor: bigint, RefundableMinor: bigint) {
  const { TenantId, UserId } = Ctx
  if (ClaimMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "too_small" }])
  const [Row] = await db.select({
    VendorId: VendorOrders.VendorId,
    Within: sql<boolean>`now() < ${VendorOrders.ProtectedUntil}`,
    CapMinor: VendorOrders.ProtectionCapMinor,
    PaymentMethod: Orders.PaymentMethod,
  }).from(VendorOrders)
    .innerJoin(Orders, and(eq(Orders.TenantId, VendorOrders.TenantId), eq(Orders.Id, VendorOrders.OrderId)))
    .where(and(eq(VendorOrders.TenantId, TenantId), eq(VendorOrders.Id, VendorOrderId), eq(Orders.CustomerId, UserId)))
  if (!Row) throw new AppError("ORDER_NOT_FOUND", 404)
  if (!OnPlatformMethods.has(Row.PaymentMethod) || Row.CapMinor === null) throw new AppError("NOT_COVERED_OFF_PLATFORM", 409)
  if (!Row.Within) throw new AppError("PROTECTION_WINDOW_CLOSED", 409)
  const Max = Row.CapMinor < RefundableMinor ? Row.CapMinor : RefundableMinor
  if (ClaimMinor > Max) throw new AppError("AMOUNT_EXCEEDS_REFUNDABLE", 409, { MaxMinor: String(Max) })
  const [Stats] = await db.select({
    Claims: sql<number>`COUNT(*)::int`,
  }).from(Disputes).where(and(eq(Disputes.TenantId, TenantId), eq(Disputes.BuyerId, UserId), gte(Disputes.OpenedAt, sql`now() - interval '365 days'`)))
  const Review = Stats.Claims >= 3 || (await IsLinkedParty(TenantId, UserId, Row.VendorId))
  return { VendorId: Row.VendorId, MaxMinor: Max, Route: Review ? "ManualReview" : "Standard" } as const
}
```

`RefundableMinor` comes from the refund function's own computation (`domains/billing/refunds.md`); the dispute open transaction re-checks it with the payment locked, so this check is for the buyer's answer, not the guard. `OnPlatformMethods` is the configured set (`Card`, `Wallet`, `Installments`, `PlatformCod`). The 20% rate rule joins delivered orders the same way and is left out for brevity.

Other stacks: the same snapshot columns and server-side checks; any language.

## Verify

- [ ] `[M]` Changing a policy leaves every existing vendor order's `ProtectedUntil` and cap unchanged.
- [ ] `[M]` A claim on an order paid off-platform is refused with `NOT_COVERED_OFF_PLATFORM`.
- [ ] `[M]` Saving a vendor holding period shorter than its protection window fails.
- [ ] `[S]` An approved claim with an empty vendor balance refunds the buyer and leaves the vendor negative by exactly the vendor share.
- [ ] `[S]` A buyer linked to the vendor is routed to review.
- [ ] `[A]` Reserve balance plus recoveries plus write-offs equals claims paid for each closed month.

## Pitfalls

- **Protection window longer than vendor holding** → vendors paid out, then claims hit an empty balance → holding ≥ window.
- **Policy read live at claim time** → buyers lose coverage they had at purchase → snapshot on the vendor order.
- **Refund waits until the vendor pays back** → buyers stuck for weeks, the guarantee means nothing → platform refunds, vendor ledger carries the recovery.

## Related

`domains/marketplace/disputes.md` · `domains/marketplace/vendor-payouts.md` · `domains/marketplace/commissions.md` · `domains/billing/refunds.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/reverse-logistics.md` · `domains/accounting/journal-entries.md` · `security/promo-coupon-abuse.md` · `backend/data/effective-dating.md`
