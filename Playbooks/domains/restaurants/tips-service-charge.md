# Tips and service charge

- **Situation:** the 12% service on dine-in bills (خدمة), whether VAT is on the service, removing the service for an unhappy table, "التيبس" left in cash or added on the card machine, a tip of 1,000 instead of 100.00, sharing tips and service between waiters, kitchen and runners (البقشيش والخدمة بتتوزع ازاي), the end-of-day tip payout, tips on a refunded bill.
- **Skip when:** hotel outlets that post to the room folio (`domains/hospitality/taxes-service-charge.md`, `domains/hospitality/room-charge-pos.md`); salon tips paid with commission (`domains/memberships/salon-services-commissions.md`).
- **Decision:** service charge is a bill line computed from dated per-branch, per-channel rule rows confirmed by the owner's accountant and snapshotted on the order at open; a tip is never a bill line and never sales, and stays out of the VAT base (the default; its tax treatment is the accountant's dated rule): it is a `Tips` row attached to the payment that carried it, held as money owed to staff until a pool distribution, computed once per business date in integer piasters with the remainder assigned explicitly, is paid out. Rates, bases, whether service is in the VAT base, waiver approval and the distribution scheme are the owner's and the accountant's; dated rules, tips as their own rows outside sales and order totals, approvals on the server and exact sums are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed service rate per branch from a rule row, cash tips not recorded |
| Standard | Card tips recorded with the payment, waiver with approval, daily tip pool with points and hours, payout through the drawer or payroll |
| Advanced | Several pools (front, kitchen, bar), service charge distribution to staff, refunds of tips, staff income-tax treatment from the accountant |

## Rules

### Minimum — always, never cut

- `BranchChargeRules (TenantId, BranchId, Code, Channels, RateBps, Base, InVatBase, ValidFrom, ValidTo, ConfirmedBy)`, `Code` in `Service`, `Vat`; the rule in force for the order's channel at open is copied to `Orders.ServiceBps`, `VatBps` and `ServiceInVatBase` (`domains/restaurants/pos-orders.md`). Rates are never constants in code; this is engineering guidance, not tax advice.
- Takeaway, delivery and aggregator orders carry no service unless a rule row for that channel says so.
- A tip never changes `SubtotalMinor`, `ServiceMinor`, `TaxMinor` or `TotalMinor`; sales, VAT and food-cost reports exclude tips.
- `Tips (TenantId, BranchId, OrderId, PaymentId, AmountMinor, Tender, ShiftId, BusinessDate, Status)` with `AmountMinor > 0`; a card payment that carries a tip has `PaymentAmount = Due + Tip`, and both rows are written in one transaction.
- Removing the service charge is a header change with a reason and a manager approval verified on the server (PIN, not the requester), audited; totals are recomputed from lines (`domains/restaurants/voids-refunds.md`).
- Tip amounts are positive integers under a per-branch ceiling; a tip above 50% of the bill or above the ceiling needs the manager approval in the same request, else `409 TIP_NEEDS_APPROVAL`.

### Standard — adds

- Cash tips handed to the cashier for the pool are a `PayIn` cash movement with `ReferenceType = 'Tip'`; payouts to staff are `PayOut` movements with `ReferenceType = 'TipPayout'` (`domains/restaurants/cash-drawer-shifts.md`), so the drawer still balances.
- Card tips are owed to staff but sit in the merchant settlement; payout comes from cash or payroll, never by reducing sales.
- Pool per branch and business date: `TipPools (TenantId, BranchId, BusinessDate, Status, TotalMinor)` unique `(TenantId, BranchId, BusinessDate)` and `TipShares (TenantId, PoolId, StaffId, Points, Minutes, AmountMinor)` unique `(TenantId, PoolId, StaffId)`; weights = role points × minutes clocked that day, shares floored, the remainder to the last staff by id (or the owner's named rule); `SUM(TipShares) = TotalMinor` asserted in the closing transaction.
- A pool is computed once, by a guarded `Open → Distributed` update after the day's shifts close; tips arriving later (a delayed card batch) go to the next open pool, never rewrite a distributed one.
- Split bills: each share's payment carries its own tip (`domains/restaurants/split-bills.md`); service charge is already inside the shares.
- Refund of a check with a card tip: the tip is refunded only when the customer asks; a refund after payout creates a negative adjustment in the next pool by the owner's rule.

### Advanced — adds

- Service charge distribution to staff (where the owner pays it out) uses the same pool mechanics with its own pool type; whether service charge is revenue or a staff liability, and how staff are taxed on tips and service, are dated rules from the accountant.
- Several pools (front 70%, kitchen 30%) as configured percentages in basis points, split with the remainder rule before the per-staff split.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bill 1,000.00 net, service 12%, VAT 14% on net + service per the branch rule | Service 120.00, VAT 156.80, total 1,276.80; a 50.00 card tip makes the card payment 1,326.80 and a 50.00 `Tips` row; VAT unchanged |
| Branch rule changed from 12% to 10% on 1 July while table 5 is open | Table 5 keeps 12% from its snapshot; orders opened after the change use 10% |
| Waiter types a 1,000.00 tip on a 120.00 bill | `409 TIP_NEEDS_APPROVAL`; with a manager PIN (not the waiter's) it is accepted and audited |
| Manager removes service for a complaint, approving his own request | `403 SELF_APPROVAL_NOT_ALLOWED` |
| Delivery order through the POS | No service line unless a delivery rule row exists |
| Pool 1,000.00 for 3 staff with equal weights | 333.33, 333.33, 333.34 (remainder on the last by id); sum 1,000.00 |
| Card tip arrives in a batch after the pool was distributed | Goes to the next open pool; the distributed pool and its payouts are untouched |
| Cashier of branch A posts a tip on branch B's order id | `404 ORDER_NOT_FOUND`; no tip row |
| Data at 100×: 300 branches, 2,000 tipped payments a day each | Tips indexed `(TenantId, BranchId, BusinessDate) WHERE "Status" = 'Held'`; pools aggregate one day per branch in one `GROUP BY`; nothing scans payments history |
| Twice / parallel: "distribute pool" pressed on two devices | Guarded `UPDATE … WHERE "Status" = 'Open'`: one computes and writes shares; the other returns the stored result |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function DistributePool(TotalMinor: bigint, Staff: { StaffId: string; Points: number; Minutes: number }[]) {
  const Sorted = [...Staff].sort((A, B) => A.StaffId.localeCompare(B.StaffId))
  const Weights = Sorted.map((S) => BigInt(S.Points) * BigInt(S.Minutes))
  const Sum = Weights.reduce((A, W) => A + W, 0n)
  if (Sorted.length === 0 || Sum === 0n) throw new AppError("POOL_HAS_NO_STAFF", 409)
  const Shares = Weights.map((W) => (TotalMinor * W) / Sum)
  Shares[Shares.length - 1] = TotalMinor - Shares.slice(0, -1).reduce((A, S) => A + S, 0n)
  return Sorted.map((S, I) => ({ ...S, AmountMinor: Shares[I] }))
}

export async function ClosePool(TenantId: string, PoolId: string) {
  return db.transaction(async (Tx) => {
    const [Pool] = await Tx.update(TipPools).set({ Status: "Distributing" })
      .where(and(eq(TipPools.TenantId, TenantId), eq(TipPools.Id, PoolId), eq(TipPools.Status, "Open"))).returning()
    if (!Pool) return null
    const Pooled = await Tx.update(Tips).set({ Status: "Pooled", PoolId })
      .where(and(eq(Tips.TenantId, TenantId), eq(Tips.BranchId, Pool.BranchId), eq(Tips.BusinessDate, Pool.BusinessDate), eq(Tips.Status, "Held")))
      .returning({ AmountMinor: Tips.AmountMinor })
    const Total = Pooled.reduce((S, T) => S + T.AmountMinor, 0n)
    const Shares = DistributePool(Total, await ClockedStaff(Tx, TenantId, Pool.BranchId, Pool.BusinessDate))
    await Tx.insert(TipShares).values(Shares.map((S) => ({ TenantId, PoolId, StaffId: S.StaffId, Points: S.Points, Minutes: S.Minutes, AmountMinor: S.AmountMinor })))
    return Tx.update(TipPools).set({ Status: "Distributed", TotalMinor: Total })
      .where(and(eq(TipPools.TenantId, TenantId), eq(TipPools.Id, PoolId))).returning()
  })
}
```

The conditional `Open → Distributing` is the claim, so a second press returns `null` and the caller shows the stored pool. The pool total is the sum of exactly the tips this `UPDATE … RETURNING` moved, so a tip committed at the same moment is either in both or in neither; one inserted after it stays `Held` and is moved to the next open pool by the daily job. `ClockedStaff` reads the day's attendance with role points through the tenant and branch filter.

## Verify

- [ ] `[M]` A tip changes no order total, no VAT and no sales report figure.
- [ ] `[M]` Service rate comes from the dated rule on the order's open time and channel.
- [ ] `[S]` Pool shares always sum exactly to the pool for random weights.
- [ ] `[S]` Distributing twice in parallel writes one set of shares.
- [ ] `[S]` Cash tips in and tip payouts keep the drawer's expected cash correct.
- [ ] `[A]` Front/kitchen percentages and per-staff shares both sum exactly.

## Pitfalls

- **Tip added to the order total** → VAT charged on tips and sales overstated → separate `Tips` row.
- **Service rate as a constant** → every branch wrong the day the rule changes → dated rows snapshotted at open.
- **Re-running distribution after late tips** → staff paid twice or shares changed after payout → late tips go to the next pool.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/split-bills.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/voids-refunds.md` · `domains/hospitality/taxes-service-charge.md` · `domains/billing/vat-egypt.md`
