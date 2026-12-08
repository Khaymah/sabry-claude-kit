# Pre-orders and backorders

- **Situation:** selling a product before it arrives ("حجز مسبق", a new phone launch), or letting customers keep ordering after stock runs out ("اطلب دلوقتي ويتشحن بعد اسبوعين"), a cap on how many we accept, expected ship date, the shipment arrives smaller than the waiting orders, who gets the first units, launch date slips, COD on pre-orders.
- **Skip when:** "notify me when back in stock" without taking an order (`domains/commerce/wishlists-back-in-stock.md`); made-to-order production (`domains/inventory/assembly-bom.md`).
- **Decision:** a variant sells beyond its stock only under a dated `BackorderPolicies` row (`PreOrder` or `Backorder`) whose `SoldUnits` is raised by a guarded relative update capped at `LimitUnits`, so the promise is bounded; `StockLevels` never go negative, the uncovered quantity of each line becomes a `Backorders` row, and incoming stock is allocated to waiting rows oldest-first in the receiving transaction before anything becomes sellable. Caps, payment rules for pre-orders and the split-shipment choice are the owner's settings.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One pre-order product at a time, prepaid only, shipped all together on arrival |
| Standard | Backorders on regular items, mixed carts, partial arrivals, delays and cancellations |
| Advanced | Launch drops with thousands of pre-orders, per-customer caps, deposits with a balance due on release |

## Rules

### Minimum — always, never cut

- No negative stock to "allow backorders": the `CHECK ("Quantity" >= 0 AND "Reserved" <= "Quantity")` stays; the uncovered part of a line is a `Backorders` row (`domains/inventory/reservations.md`).
- Accepting backordered units is one guarded update: `SET "SoldUnits" = "SoldUnits" + $n WHERE "SoldUnits" + $n <= "LimitUnits" AND "StartsAt" <= $Now AND $Now < "EndsAt"`; no row → `409 OUT_OF_STOCK` (the code checkout already uses). `CHECK ("SoldUnits" BETWEEN 0 AND "LimitUnits")`.
- The order line snapshots its price, `BackorderedQuantity` and `ExpectedShipDate` at placement; a later launch price or date change never edits it (`backend/data/money.md`).
- Pre-orders are prepaid by default: `AllowCodForPreorders` is a tenant setting, default `false`, because COD refusal on an item that arrives weeks later is high; card payments are captured at order, not authorised for weeks (gateway holds expire; confirm the provider's limit).
- Every policy, backorder and allocation query or update carries `TenantId`; a policy edit on another tenant's variant → `404`.

### Standard — adds

- Checkout per line: reserve what stock covers with the guarded reserve, take the remainder from the policy, write one `Backorders(TenantId, OrderLineId, VariantId, Quantity, AllocatedQuantity, Status)` row; all in the order transaction.
- The receiving transaction (`domains/inventory/purchase-orders-receiving.md`) calls `AllocateIncoming`: the stock row is locked, waiting backorders are locked in `(CreatedAt, Id)` order and filled oldest first, partial fills allowed, and the allocated units are added to `Reserved` in the same transaction, so walk-in sales never take them.
- A backorder becomes `Allocated` when fully covered; its order line then follows normal fulfilment. Mixed carts ship per the owner's rule: `ShipTogether` (hold the order) or `ShipAvailable` (split, shipping charged once; `domains/commerce/split-shipments-fulfilment.md`).
- Customer cancels a backorder not yet shipped: lock the stock row first (the order `AllocateIncoming` uses, so the two cannot deadlock), then guarded `Status IN ('Waiting', 'Allocated') → 'Cancelled'`, `SoldUnits` lowered by the unallocated units, allocated units released from `Reserved`, then `AllocateIncoming` runs for the next in line; refund through `domains/billing/refunds.md`.
- `ExpectedShipDate` passing with units still waiting triggers a job that notifies the customer with a new date and a one-click cancel-with-full-refund (consumer protection rules: confirm wording with the owner's lawyer).
- The tax point of prepaid pre-orders (invoice at payment or at delivery) is the accountant's decision, stored as a dated tenant setting (`domains/commerce/order-invoices.md`).

### Advanced — adds

- Per-customer cap per launch: unique counter rows `(PolicyId, CustomerId)` with a guarded increment.
- Deposit pre-orders: deposit captured now, `BalanceDueMinor` on the order, payment link sent on allocation; unpaid after N days → allocation released to the next in line.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Limit 100 pre-orders, 101st order | Guarded update matches no row → `409 OUT_OF_STOCK`; `SoldUnits` stays 100 |
| Cart of 5 units, 2 in stock, backorders allowed | 2 reserved now, 3 in a `Backorders` row, `SoldUnits` +3, one order |
| Shipment of 60 arrives for 100 waiting units in 40 orders | Oldest orders filled first; the order where stock runs out gets a partial fill and stays `Waiting` for the rest |
| Policy window ended (`EndsAt` passed) while the cart was open | Checkout `409 OUT_OF_STOCK` for the backordered part; nothing created |
| Launch price set lower than the pre-order price | Placed orders keep their snapshot; any price-protection refund is an owner decision, done as refund rows |
| COD selected for a pre-order item with `AllowCodForPreorders = false` | `409 PAYMENT_METHOD_NOT_ALLOWED`; the client offers card or wallet |
| Customer cancels after units were allocated to them | Units released from `Reserved` and allocated to the next waiting order in the same transaction |
| Staff edits the policy of another tenant's variant | `404 VARIANT_NOT_FOUND`; nothing changes |
| Data at 100× (8,000 waiting backorders, 5,000 units received) | Allocation in batches of 500 waiting rows per transaction on index `(TenantId, VariantId, CreatedAt, Id) WHERE "Status" = 'Waiting'`, one `UPDATE … FROM (VALUES …)` per batch, the job repeats until stock or queue is exhausted |
| Twice / parallel: two receipts for the same variant committed at once | Same warehouse: the stock row lock serialises `AllocateIncoming`; different warehouses: the second waits on the backorder row locks and re-reads their latest `AllocatedQuantity`; no unit allocated twice, no order skipped |
| Twice / parallel: 2,000 buyers at a launch on 500 pre-order slots | The guarded `SoldUnits` update admits exactly 500 units |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Backorders = pgTable("Backorders", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), OrderLineId: uuid("OrderLineId").notNull(),
  VariantId: uuid("VariantId").notNull(), Quantity: integer("Quantity").notNull(), AllocatedQuantity: integer("AllocatedQuantity").notNull().default(0),
  Status: text("Status").$type<"Waiting" | "Allocated" | "Cancelled">().notNull().default("Waiting"),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull(),
}, (T) => [
  uniqueIndex("BackordersOrderLine").on(T.TenantId, T.OrderLineId),
  check("BackorderAllocated", sql`${T.AllocatedQuantity} >= 0 AND ${T.AllocatedQuantity} <= ${T.Quantity}`),
  index("BackordersQueue").on(T.TenantId, T.VariantId, T.CreatedAt, T.Id).where(sql`"Status" = 'Waiting'`),
])

export async function TakeBackorderUnits(Tx: TTx, TenantId: string, VariantId: string, Units: number, Now: Date) {
  if (Units === 0) return
  const Taken = await Tx.update(BackorderPolicies).set({ SoldUnits: sql`${BackorderPolicies.SoldUnits} + ${Units}` })
    .where(and(eq(BackorderPolicies.TenantId, TenantId), eq(BackorderPolicies.VariantId, VariantId),
      sql`${BackorderPolicies.SoldUnits} + ${Units} <= ${BackorderPolicies.LimitUnits}`,
      sql`${BackorderPolicies.StartsAt} <= ${Now.toISOString()}::timestamptz AND ${Now.toISOString()}::timestamptz < ${BackorderPolicies.EndsAt}`))
    .returning({ SoldUnits: BackorderPolicies.SoldUnits })
  if (Taken.length === 0) throw new AppError("OUT_OF_STOCK", 409, { VariantIds: [VariantId] })
}

export async function AllocateIncoming(Tx: TTx, TenantId: string, BranchId: string, VariantId: string) {
  const [Level] = await Tx.select({ Free: sql<number>`(${StockLevels.Quantity} - ${StockLevels.Reserved})::int` }).from(StockLevels)
    .where(and(eq(StockLevels.TenantId, TenantId), eq(StockLevels.BranchId, BranchId), eq(StockLevels.ProductId, VariantId))).for("update")
  let Free = Level?.Free ?? 0
  if (Free <= 0) return []
  const Waiting = await Tx.select({ Id: Backorders.Id, Need: sql<number>`(${Backorders.Quantity} - ${Backorders.AllocatedQuantity})::int` }).from(Backorders)
    .where(and(eq(Backorders.TenantId, TenantId), eq(Backorders.VariantId, VariantId), eq(Backorders.Status, "Waiting")))
    .orderBy(asc(Backorders.CreatedAt), asc(Backorders.Id)).limit(500).for("update")
  const Plan: { Id: string; Units: number }[] = []
  for (const W of Waiting) {
    if (Free === 0) break
    const Units = Math.min(Free, W.Need)
    Plan.push({ Id: W.Id, Units })
    Free -= Units
  }
  if (Plan.length === 0) return []
  const Total = Plan.reduce((S, P) => S + P.Units, 0)
  const Values = sql.join(Plan.map((P) => sql`(${P.Id}::uuid, ${P.Units}::int)`), sql`, `)
  await Tx.execute(sql`
    UPDATE "Backorders" B SET "AllocatedQuantity" = B."AllocatedQuantity" + V."Units",
      "Status" = CASE WHEN B."AllocatedQuantity" + V."Units" = B."Quantity" THEN 'Allocated' ELSE 'Waiting' END
    FROM (VALUES ${Values}) AS V("Id", "Units")
    WHERE B."TenantId" = ${TenantId} AND B."Id" = V."Id" AND B."Status" = 'Waiting'`)
  await Tx.update(StockLevels).set({ Reserved: sql`${StockLevels.Reserved} + ${Total}` })
    .where(and(eq(StockLevels.TenantId, TenantId), eq(StockLevels.BranchId, BranchId), eq(StockLevels.ProductId, VariantId)))
  return Plan
}
```

`BackorderPolicies(TenantId, VariantId, Mode, LimitUnits, SoldUnits, StartsAt, EndsAt)` carries the `CHECK` from the rules. `StockLevels.ProductId` holds the variant id, as in `domains/inventory/multi-warehouse-allocation.md`. `AllocateIncoming` runs in the receiving transaction after the receipt raised `Quantity`; units it adds to `Reserved` belong to `Backorders.AllocatedQuantity`, so any job that recomputes `Reserved` from holds counts allocated, unshipped backorders too; a remaining queue is drained by the same function from a job.

Other stacks: the same two guarded statements in any ORM; never `if (Stock < 0) allow` in application code.

## Verify

- [ ] `[M]` 1,000 parallel orders on a 100-unit pre-order admit exactly 100 units.
- [ ] `[M]` `StockLevels.Quantity` is never negative after backorders are taken.
- [ ] `[S]` Receiving 60 units for 100 waiting fills the oldest orders first and leaves `Free = 0`.
- [ ] `[S]` Cancelling an allocated backorder moves its units to the next waiting order.
- [ ] `[A]` A deposit pre-order unpaid after the deadline releases its allocation.

## Pitfalls

- **Allowing negative stock** → no cap, reports wrong, cost valuation breaks → bounded policy plus `Backorders` rows.
- **Receipt adds stock to general sale first** → walk-ins take units owed to people who paid weeks ago → allocate in the receiving transaction.
- **Allocating in `Id` order of random UUIDs** → not first come first served → `(CreatedAt, Id)`.
- **Authorising the card for a 6-week pre-order** → the hold expires, capture fails → capture at order, refund on cancel.

## Related

`domains/inventory/reservations.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/commerce/cart-checkout.md` · `domains/commerce/split-shipments-fulfilment.md` · `domains/billing/refunds.md` · `backend/data/concurrency.md`
