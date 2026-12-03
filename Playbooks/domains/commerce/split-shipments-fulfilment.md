# Split shipments and fulfilment

- **Situation:** one order shipped in several parcels (two warehouses, a backordered item, too big for one box), "2 of 3 items shipped", the customer gets part of the order, COD for an order in two parcels, the second parcel refused at the door, cancelling the items that were not shipped yet, order status when parcels arrive on different days.
- **Skip when:** every order always ships as one parcel from one place; which warehouse ships what is `domains/inventory/multi-warehouse-allocation.md`; carrier labels and AWBs are `domains/logistics/carrier-labels.md`; picking is `domains/logistics/warehouse-picking.md`.
- **Decision:** fulfilment is recorded per shipment: `Shipments` with `ShipmentLines(OrderLineId, Quantity)`, and each order line carries `ShippedQuantity` and `CancelledQuantity` raised only by guarded updates capped at its `Quantity`; the order status is derived from its shipments through `ChangeStatus` (Shipped when every open unit is handed over, Delivered when every shipment is delivered), shipping is charged once on the order, and a COD order's amount is split across shipments so the parts always sum exactly to what is due. The owner's split policy and COD split rule win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Occasional second parcel, prepaid orders only |
| Standard | Several warehouses or backorders, COD split across parcels, partial cancellation of unshipped items |
| Advanced | Ship-from-store, marketplace vendors shipping their own parts, per-shipment SLAs |

## Rules

### Minimum — always, never cut

- `OrderLines.ShippedQuantity` and `CancelledQuantity` with `CHECK ("ShippedQuantity" + "CancelledQuantity" <= "Quantity")`; creating a shipment raises `ShippedQuantity` with one `UPDATE … FROM (VALUES …) WHERE … AND "ShippedQuantity" + "CancelledQuantity" + V."Quantity" <= "Quantity"`; fewer rows back than lines asked → `409 SHIPMENT_QUANTITY_EXCEEDED` naming the lines, whole shipment rolled back.
- The order row is locked with the tenant filter first (`FOR UPDATE`), so two packers on one order serialise; an order not in a shippable status → `409 INVALID_TRANSITION`.
- Lines in the request are validated (1–200 lines, positive integer quantities, no duplicate line ids → `400 VALIDATION_FAILED`) and must belong to that order; a line of another order or tenant never matches the guarded update.
- Shipping is charged once, on the order (`ShippingMinor`), never again per parcel; courier cost per parcel is an expense row (`domains/commerce/shipping.md`).
- The carrier label call happens after commit through the outbox (`Enqueue`), never inside the transaction.

### Standard — adds

- COD split: each shipment stores `CodAmountMinor` = the order's remaining COD × (this shipment's paid value ÷ paid value of all units still open), floored; the shipment that closes the last open units takes the exact remainder, so `Σ shipments = Orders.CodAmountMinor`. The owner may choose "shipping on the first parcel"; the sum rule stays.
- Order status from shipments, in one function: any open unit not handed to the courier → stays `Processing`; all handed over → `Shipped`; all non-cancelled shipments delivered → `Delivered`; the line view shows "2 of 3 shipped" from the quantities.
- Cancelling unshipped units: guarded `CancelledQuantity + n <= Quantity - ShippedQuantity`; in the same transaction stock is released and the units' paid share (line paid amount × n ÷ `Quantity`, remainder on the last unit) lowers `Orders.CodAmountMinor` for COD, or becomes a refund row for prepaid orders with the gateway call after commit (`domains/billing/refunds.md`). This is not an order edit: `domains/commerce/order-editing.md` stops at `Processing`. If nothing open remains, status derives as above.
- A shipment cancelled before handover (label voided) lowers `ShippedQuantity` by its lines and drops out of the COD sum (`Status <> 'Cancelled'`), in one transaction.
- A COD parcel refused at the door: courier status `ReturnToSender`; on receipt its units become `CancelledQuantity` (restock by condition, `domains/logistics/reverse-logistics.md`); nothing was collected, so no refund; the order derives from the remaining shipments.
- Shipment numbers come from `NextNumber(Tx, TenantId, "Shipment", Year)` (`backend/data/ids-and-numbers.md`), taken last in the transaction.
- Customer notifications are per shipment ("parcel 1 of 2 is on its way"), deduplicated by `(ShipmentId, Status)` in the outbox.

### Advanced — adds

- Per-shipment invoices or e-receipts when the accountant requires the tax point at delivery (`domains/commerce/order-invoices.md`).
- Vendor shipments in a marketplace map to vendor sub-orders (`domains/marketplace/multi-vendor-orders.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Line of 3, shipment of 2 then another of 2 | Second shipment → `409 SHIPMENT_QUANTITY_EXCEEDED`; `ShippedQuantity` stays 2 |
| COD order 1,060.00 (goods 600.00 + 400.00, shipping 60.00) in two parcels | First parcel collects 636.00 (1,060.00 × 600 ÷ 1,000, floored); the second, closing the last units, the remainder 424.00; sum exactly 1,060.00 |
| Second COD parcel refused | Its units become cancelled on receipt; the first parcel's collection stands; order ends `Delivered` for what was delivered, with the cancelled lines shown |
| Customer cancels the backordered item while the rest shipped | Guarded cancel of the open units; COD or refund reduced by that line's paid share; status derives `Shipped` or `Delivered` |
| Two packers create shipments for the same order at once | The order row lock serialises them; the second sees the updated `ShippedQuantity` and fails if over |
| Packer posts an `OrderLineId` of another order or tenant | Guarded update matches no row → `409 SHIPMENT_QUANTITY_EXCEEDED` for that line; the order itself of another tenant → `404 ORDER_NOT_FOUND` |
| Label creation fails at the carrier | Shipment stays `Requested` (the status `domains/logistics/carrier-labels.md` starts from); its job resolves the ambiguous failure by reference lookup, no second label |
| Old orders before shipments existed | Backfilled with one shipment holding all lines and the order's COD amount; never re-split |
| Data at 100× (300 shipments/min at a sale, orders with 50 lines) | Two set-based statements per shipment (guarded line update, sums); order row locked for milliseconds; shipments indexed `(TenantId, OrderId)` |
| Twice / parallel: "Create shipment" retried after a timeout | Idempotency key on the request returns the first shipment (`backend/reliability/idempotency.md`); no second `ShippedQuantity` increase |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TPick = { OrderLineId: string; Quantity: number }

export async function CreateShipment(Tx: TTx, TenantId: string, OrderId: string, WarehouseId: string, Picks: TPick[], Zone: string, Now: Date) {
  if (Picks.length === 0 || Picks.length > 200 || Picks.some((P) => !Number.isSafeInteger(P.Quantity) || P.Quantity < 1)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "invalid" }])
  if (new Set(Picks.map((P) => P.OrderLineId)).size !== Picks.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "duplicate_line" }])
  const [Order] = await Tx.select({ Status: Orders.Status, CodAmountMinor: Orders.CodAmountMinor }).from(Orders)
    .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId))).for("update")
  if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
  if (Order.Status !== "Processing") throw new AppError("INVALID_TRANSITION", 409, { Current: Order.Status })
  const Values = sql.join(Picks.map((P) => sql`(${P.OrderLineId}::uuid, ${P.Quantity}::int)`), sql`, `)
  const Shipped = await Tx.execute<{ Id: string }>(sql`
    UPDATE "OrderLines" L SET "ShippedQuantity" = L."ShippedQuantity" + V."Quantity"
    FROM (VALUES ${Values}) AS V("Id", "Quantity")
    WHERE L."TenantId" = ${TenantId} AND L."OrderId" = ${OrderId} AND L."Id" = V."Id"
      AND L."ShippedQuantity" + L."CancelledQuantity" + V."Quantity" <= L."Quantity"
    RETURNING L."Id"`)
  if (Shipped.length !== Picks.length) throw new AppError("SHIPMENT_QUANTITY_EXCEEDED", 409, { OrderLineIds: Picks.map((P) => P.OrderLineId).filter((Id) => !Shipped.some((S) => S.Id === Id)) })
  const Paid = sql`(${OrderLines.UnitPriceMinor} * ${OrderLines.Quantity} - ${OrderLines.DiscountMinor} + ${OrderLines.TaxMinor})`
  const [Sums] = await Tx.select({
    UnitsLeft: sql<number>`SUM(${OrderLines.Quantity} - ${OrderLines.ShippedQuantity} - ${OrderLines.CancelledQuantity})::int`,
    OpenPaid: sql<string>`SUM(${Paid} * (${OrderLines.Quantity} - ${OrderLines.ShippedQuantity} - ${OrderLines.CancelledQuantity} + COALESCE(V."Q", 0)) / ${OrderLines.Quantity})::text`,
    PickedPaid: sql<string>`SUM(${Paid} * COALESCE(V."Q", 0) / ${OrderLines.Quantity})::text`,
  }).from(OrderLines).leftJoin(sql`(VALUES ${Values}) AS V("Id", "Q")`, sql`V."Id" = ${OrderLines.Id}`)
    .where(and(eq(OrderLines.TenantId, TenantId), eq(OrderLines.OrderId, OrderId)))
  const [Before] = await Tx.select({ Cod: sql<string>`COALESCE(SUM(${Shipments.CodAmountMinor}), 0)::text` }).from(Shipments)
    .where(and(eq(Shipments.TenantId, TenantId), eq(Shipments.OrderId, OrderId), sql`${Shipments.Status} <> 'Cancelled'`))
  const Remaining = Order.CodAmountMinor - BigInt(Before.Cod)
  const OpenPaid = BigInt(Sums.OpenPaid)
  const Cod = Sums.UnitsLeft === 0 || OpenPaid === 0n ? Remaining : (Remaining * BigInt(Sums.PickedPaid)) / OpenPaid
  const Seq = await NextNumber(Tx, TenantId, "Shipment", TenantYear(Now, Zone))
  const [Shipment] = await Tx.insert(Shipments).values({ TenantId, OrderId, WarehouseId, Number: `SHP-${TenantYear(Now, Zone)}-${String(Seq).padStart(6, "0")}`, Status: "Requested", CodAmountMinor: Cod }).returning({ Id: Shipments.Id, Number: Shipments.Number })
  await Tx.insert(ShipmentLines).values(Picks.map((P) => ({ TenantId, ShipmentId: Shipment.Id, OrderLineId: P.OrderLineId, Quantity: P.Quantity })))
  await Enqueue(Tx, TenantId, "Shipment.CreateLabel", { ShipmentId: Shipment.Id })
  return { ...Shipment, CodAmountMinor: String(Cod), UnitsLeft: Sums.UnitsLeft }
}
```

`Paid` is the stored line total with exclusive prices; with `PricesIncludeVat` it is `UnitPriceMinor × Quantity − DiscountMinor`. Integer division per line only shapes the proportion; the final shipment's remainder keeps the sum exact.

Other stacks: any ORM, as long as the quantity cap is in the `UPDATE`'s `WHERE` and the COD remainder lands on the closing shipment.

## Verify

- [ ] `[M]` Shipping more units than ordered fails and changes no line.
- [ ] `[M]` Two parallel shipment creations on one order never exceed a line's quantity.
- [ ] `[S]` For random splits, shipments' `CodAmountMinor` sum to the order's `CodAmountMinor`.
- [ ] `[S]` A refused COD parcel leaves the order `Delivered` for the other parcel and restocks on receipt.
- [ ] `[A]` A per-shipment invoice sums, across shipments, to the order totals.

## Pitfalls

- **Shipping fee charged per parcel** → customer pays twice for our split → once on the order.
- **COD amount = order total on every parcel** → courier collects twice → split with exact remainder.
- **Order status set by whichever parcel's webhook arrives last** → flips back and forth → derive from all shipments.
- **Fulfilled quantity counted from shipment rows on every read without a cap** → over-shipping goes unnoticed → guarded line counters.

## Related

`domains/inventory/multi-warehouse-allocation.md` · `domains/commerce/order-state-machine.md` · `domains/commerce/shipping.md` · `domains/logistics/carrier-labels.md` · `domains/commerce/order-editing.md` · `domains/logistics/reverse-logistics.md`
