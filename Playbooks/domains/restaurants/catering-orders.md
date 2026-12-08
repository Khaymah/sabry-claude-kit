# Catering orders

- **Situation:** event and corporate catering (تجهيز حفلات وعزومات، بوفيه، وجبات شركات، بوكسات افطار رمضان): a quote per head for a date weeks away, a deposit to confirm, the final guest count three days before, "زودنا 20 فرد يوم الحفلة", the kitchen's limit per day, delivery and setup with chafing dishes that must come back, cancellation a week before, a company that pays by invoice after the event.
- **Skip when:** ordinary delivery or takeaway orders for today (`domains/restaurants/delivery-orders-zones.md`); a recurring daily lunch contract billed monthly (`domains/billing/usage-invoices.md`).
- **Decision:** a catering order is a dated document priced on the server from package and item rows snapshotted when the customer accepts the quote, that takes the kitchen's daily capacity by a conditional counter, keeps its own payment schedule whose rows sum to the total with the remainder on the last row, bills `max(final count, guaranteed count)` after the final-count cut-off, and turns into production and transfers only when the count is final; changes are versioned edits and cancellations follow the snapshotted tiers with refunds as rows. Packages, cut-offs, tiers, guarantees and codes are the owner's or the accountant's when stated; server-side pricing, the capacity counter, exact schedules and idempotent payments are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few event orders a month, a price per head, deposit and balance |
| Standard | Quotes with expiry, daily kitchen capacity, final-count cut-off, payment schedule, cancellation tiers, equipment tracking |
| Advanced | Corporate accounts on invoice terms, Ramadan box programmes with daily deliveries, production feeding the central kitchen |

## Rules

### Minimum — always, never cut

- `CateringOrders (TenantId, KitchenId, CustomerId, EventAt, ProductionDate, DeliveryWindowFrom, DeliveryWindowTo, GuestCount, GuaranteedCount, BilledCount, FinalCountDueAt, Status, PriceSnapshot, PolicySnapshot, TotalMinor, PaidMinor, Version)` with statuses `Quoted`, `Confirmed`, `Final`, `InProduction`, `Delivered`, `Closed`, `Cancelled`.
- Prices come from package rows (`PerHeadMinor`, minimum guests, included items) and item rows on the server; the client sends package ids, item ids, counts and dates; any price in the body is ignored. Totals are integer piasters (`backend/data/money.md`).
- Accepting a quote snapshots packages, prices, service and VAT rules, and the cancellation tiers; later menu changes never touch the order.
- Bounds: guests 1–5,000 (owner's ceiling), event date at least the package's lead time ahead and at most 366 days, notes ≤ 1,000 characters plain text.
- Every payment takes an `Idempotency-Key` and every query filters `TenantId` and the user's kitchens or branches; another tenant's or branch's order id → `404`.

### Standard — adds

- Capacity: `CateringCapacity (TenantId, KitchenId, ProductionDate, MaxCovers, BookedCovers)` unique `(TenantId, KitchenId, ProductionDate)` with `CHECK ("BookedCovers" BETWEEN 0 AND "MaxCovers")`; confirmation takes covers with `"BookedCovers" + $n <= "MaxCovers"`; count changes apply the difference the same way; cancellation releases it in the same transaction; full → `409 KITCHEN_FULL_FOR_DATE`.
- Payment schedule: `CateringInstallments (TenantId, OrderId, Seq, DueAt, WeightBps, AmountMinor, Status)` unique `(TenantId, OrderId, Seq)`; default 50% deposit at confirmation and the balance before the event; amounts split in integer piasters with the remainder on the last open row, re-split over open rows when the total changes, never touching paid rows; an increase with no open row left adds a new balance row.
- Final count: before `FinalCountDueAt` (default 72 h before `EventAt`) the count moves freely; after it, increases are accepted only if capacity allows and the kitchen confirms, decreases still bill the final count; the billed count is `max(final count, GuaranteedCount)`.
- Edits are optimistic: `UPDATE … WHERE "Version" = $v` → `409 EDIT_CONFLICT` with the current order (`backend/data/concurrency.md`).
- Cancellation tiers from the snapshot by hours before `EventAt` (for example ≥ 7 days: deposit refunded; 3–7 days: deposit kept; < 72 h: full total); refunds through `CreateRefund` of `domains/billing/refunds.md` after commit.
- Going `Final` generates the prep list and, with a central kitchen, the requisition lines for the event date (`domains/restaurants/central-kitchen-transfers.md`); stock is consumed by production, not at order time.
- Equipment lent (chafing dishes, urns) is listed per order with issue and return counts; missing items become a charge line by the owner's price list.
- Company customers get a tax invoice from the issued numbers (`backend/data/ids-and-numbers.md`) and, where required, an e-invoice (`domains/billing/vat-egypt.md`); VAT and any service charge on staffed events follow the accountant's dated rules.

### Advanced — adds

- Corporate accounts on credit terms: confirmation without deposit within the account's credit limit (`domains/commerce/b2b-price-lists-credit-terms.md`).
- Ramadan iftar programmes: one order with a delivery row per date (boxes per day), each delivered before that date's maghrib from dated rows; capacity taken per date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 150 guests × 285.00 per head | Total 42,750.00 before tax; deposit 21,375.00, balance 21,375.00 |
| Total 1,000.01 split 50/50 | 500.00 deposit, 500.01 balance (remainder on the last row) |
| Customer lowers 150 → 120 after the cut-off, guarantee 150 | Billed for 150; kitchen prepares 120 or 150 by the owner's rule; capacity released for 30 |
| Customer raises 150 → 180 the day before, kitchen at capacity | `409 KITCHEN_FULL_FOR_DATE`; the order keeps 150 |
| Two salespeople confirm events for the last 200 covers of a Thursday | Conditional increment: one confirms, the other gets `409 KITCHEN_FULL_FOR_DATE` |
| Cancellation 5 days before with deposit paid | Tier "3–7 days": deposit kept, nothing refunded; an unpaid balance is cancelled |
| Package price raised after the quote was accepted | Snapshot price applies; a new quote uses the new price |
| Quote accepted after its expiry date | `409 QUOTE_EXPIRED` with a re-priced quote |
| Event at 01:00 after a wedding, delivery window 23:30–00:30 | `EventAt` and windows are instants; capacity day is the kitchen's production date stored on the order, not the calendar date of `EventAt` |
| Sales user of branch A opens branch B's catering order | `404`; branch scope in the `WHERE` |
| Data at 100×: 3,000 iftar box deliveries a day in Ramadan | Delivery rows indexed `(TenantId, KitchenId, DeliveryDate)`; capacity per date is one row; prep lists aggregate one date with `GROUP BY` |
| Twice / parallel: deposit payment callback and a manual cash entry for the same installment | Guarded `UPDATE "CateringInstallments" … WHERE "Status" = 'Open'`: one marks it paid; the other is recorded and refunded as an overpayment |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SplitSchedule(TotalMinor: bigint, PaidMinor: bigint, OpenWeightsBps: bigint[]) {
  const Due = TotalMinor - PaidMinor
  if (Due < 0n) throw new AppError("OVERPAID", 409, { OverMinor: (-Due).toString() })
  const Sum = OpenWeightsBps.reduce((S, W) => S + W, 0n)
  const Parts = OpenWeightsBps.map((W) => (Due * W) / Sum)
  Parts[Parts.length - 1] = Due - Parts.slice(0, -1).reduce((S, P) => S + P, 0n)
  return Parts
}

export async function ChangeGuestCount(Ctx: TPosCtx, OrderId: string, Version: number, NewCount: number, Now: Date) {
  if (!Number.isInteger(NewCount) || NewCount < 1 || NewCount > 5_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "GuestCount", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [O] = await Tx.select().from(CateringOrders)
      .where(and(eq(CateringOrders.TenantId, Ctx.TenantId), eq(CateringOrders.Id, OrderId), inArray(CateringOrders.KitchenId, Ctx.BranchIds))).for("update")
    if (!O) throw new AppError("CATERING_ORDER_NOT_FOUND", 404)
    if (O.Version !== Version) throw new AppError("EDIT_CONFLICT", 409, { Current: O.Version })
    if (!["Confirmed", "Final"].includes(O.Status)) throw new AppError("CATERING_ORDER_LOCKED", 409)
    const Delta = NewCount - O.GuestCount
    if (Delta !== 0) {
      const [Cap] = await Tx.update(CateringCapacity).set({ BookedCovers: sql`${CateringCapacity.BookedCovers} + ${Delta}` })
        .where(and(eq(CateringCapacity.TenantId, Ctx.TenantId), eq(CateringCapacity.KitchenId, O.KitchenId), eq(CateringCapacity.ProductionDate, O.ProductionDate),
          sql`${CateringCapacity.BookedCovers} + ${Delta} <= ${CateringCapacity.MaxCovers}`))
        .returning({ Id: CateringCapacity.Id })
      if (!Cap) throw new AppError("KITCHEN_FULL_FOR_DATE", 409)
    }
    const AfterCutoff = Now >= O.FinalCountDueAt
    const Billed = Math.max(NewCount, O.GuaranteedCount, AfterCutoff ? O.BilledCount : 0)
    const TotalMinor = PriceFromSnapshot(O.PriceSnapshot, Billed)
    const Open = await Tx.select().from(CateringInstallments)
      .where(and(eq(CateringInstallments.TenantId, Ctx.TenantId), eq(CateringInstallments.OrderId, OrderId), eq(CateringInstallments.Status, "Open")))
      .orderBy(CateringInstallments.Seq).for("update")
    if (Open.length) {
      const Parts = SplitSchedule(TotalMinor, O.PaidMinor, Open.map((I) => I.WeightBps))
      for (const [I, Row] of Open.entries()) await Tx.update(CateringInstallments).set({ AmountMinor: Parts[I] })
        .where(and(eq(CateringInstallments.TenantId, Ctx.TenantId), eq(CateringInstallments.Id, Row.Id)))
    }
    await Tx.update(CateringOrders).set({ GuestCount: NewCount, BilledCount: Billed, TotalMinor, Version: O.Version + 1 })
      .where(and(eq(CateringOrders.TenantId, Ctx.TenantId), eq(CateringOrders.Id, OrderId)))
    return { Billed, TotalMinor }
  })
}
```

`PriceFromSnapshot` is pure: per-head price × billed count plus fixed items, service and VAT from the snapshot's rules, half-up per line. After the cut-off the billed count never drops below what it was, matching "decreases still bill the final count". The kitchen's confirmation for a late increase is checked by the handler before this call.

## Verify

- [ ] `[M]` A client-sent price or total is ignored; the total comes from the snapshot.
- [ ] `[M]` Installments always sum to the total for random totals and weights.
- [ ] `[S]` Parallel confirmations never book more covers than the day's capacity.
- [ ] `[S]` A decrease after the cut-off does not lower the bill; a stale `Version` gets `409 EDIT_CONFLICT`.
- [ ] `[A]` A Ramadan programme takes capacity per delivery date and each date has its own maghrib deadline.

## Pitfalls

- **Re-pricing at the event from today's menu** → the customer is billed a different price than accepted → snapshot at acceptance.
- **Checking capacity by summing orders, then confirming** → two events confirmed into the last covers → conditional counter.
- **Recomputing the whole schedule including paid rows** → paid deposit amounts change → re-split open rows only.

## Related

`domains/restaurants/central-kitchen-transfers.md` · `domains/restaurants/delivery-orders-zones.md` · `domains/billing/refunds.md` · `domains/billing/vat-egypt.md` · `backend/data/concurrency.md` · `domains/commerce/b2b-price-lists-credit-terms.md`
