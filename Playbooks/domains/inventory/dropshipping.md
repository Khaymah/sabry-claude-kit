# Dropshipping

- **Situation:** selling items the supplier ships straight to the customer ("المورد بيشحن للعميل مباشرة", dropshipping), a supplier stock feed that is hours old, the supplier rejects the order after the customer paid, tracking numbers from the supplier, cost of sales with no stock, cash on delivery when the supplier's courier delivers, returns that go back to the supplier, "the site sold it but the supplier ran out".
- **Skip when:** we hold the goods ourselves, even briefly (normal receiving and selling); consignment goods kept in our shop (`domains/inventory/consignment-stock.md`); a marketplace where the vendor owns the sale and invoices the customer (`domains/marketplace/multi-vendor-orders.md`).
- **Decision:** a drop-shipped order line never touches `StockLevels` or the stock ledger: its availability is the supplier's latest feed minus what we already committed since that feed (a guarded relative update on `SupplierAvailability`, with a staleness limit), and confirming the order creates, in the same transaction, one `DropShipOrders` row per order line (a purchase order to that line's supplier with the customer as ship-to) and an outbox job that sends it after commit; cost of sales is posted from that purchase order's cost when the supplier confirms shipment. Feed staleness, SLA hours and codes are defaults when the project has none; no stock movement for goods we never held, one supplier order per order line and minimal customer data to the supplier are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two suppliers, orders emailed, tracking typed in by staff |
| Standard | Supplier feeds, committed quantity, acceptance SLA, tracking by API or portal, cost of sales at shipment |
| Advanced | Many suppliers per item with routing by cost and SLA, stock-first-then-dropship per line, supplier scorecards |

## Rules

### Minimum — always, never cut

- A variant or supplier-item marked `FulfilmentMode = 'DropShip'` is sold from the supplier's availability; it has no `StockLevels` row and gets no `Sale` movement. Owned stock of the same item, if any, is a separate fulfilment decision per line, never a mix inside one line.
- The supplier order is created in the order-confirmation transaction (`DropShipOrders`, unique `(TenantId, OrderLineId)`) and sent by an outbox job after commit, with `DedupeKey = 'DropShip:' + DropShipOrderId` (`backend/reliability/background-jobs.md`, `architecture/events-side-effects.md`); never call the supplier's API inside the transaction.
- The supplier receives only the ship-to name, phone, address and line items; never the customer's email, order history or payment data (`security/personal-data.md`).
- A supplier portal user sees only its own drop-ship orders: every query filters `TenantId` and `SupplierId` from the session; another supplier's order id → `404`.
- Quantities are integers 1 to the line cap; the supplier cost on the order comes from the price list in force on the order date (`domains/inventory/supplier-price-lists.md`), never from the client.

### Standard — adds

- `SupplierAvailability(TenantId, SupplierId, VariantId, Quantity, Committed, ReportedAt)`: a sale is `UPDATE … SET "Committed" = "Committed" + $q WHERE … AND "Quantity" - "Committed" >= $q AND "ReportedAt" > $now - interval '6 hours' RETURNING`; no row → `409 OUT_OF_STOCK`. A new feed sets `Quantity` and `ReportedAt` and resets `Committed` to the units of our drop-ship orders not yet sent (`SentAt IS NULL`) or sent after the new `ReportedAt` (the feed already counts the older ones). `SentAt` is set by the send job when the supplier acknowledges the order, never at confirmation.
- Acceptance SLA: the supplier accepts or rejects within the owner's hours (default 24, `backend/workflows/sla-timers.md`); a rejection or a missed SLA re-routes to the next supplier of that item if one exists, else cancels the line and starts the refund (`domains/billing/refunds.md`) and tells the customer.
- Shipment confirmation (portal, API or verified webhook with `ProcessedWebhooks`, `security/incoming-webhook-verification.md`) stores carrier and tracking and raises the order line's `ShippedQuantity` (`domains/commerce/split-shipments-fulfilment.md`).
- At shipment confirmation, post cost of sales through `PostDocument` (`SourceType = 'DropShipOrder'`, `Purpose = 'DropShipCost'`): debit `CostOfSales`, credit `GoodsReceivedNotBilled` with the supplier as party; the supplier's bill later clears it (`domains/accounting/accounts-payable.md`).
- Margin guard: a line whose supplier cost (incl. supplier shipping) exceeds its net price blocks confirmation with `409 NEGATIVE_MARGIN` unless the owner allows it per item.
- Cash on delivery only when the supplier's courier remits the cash to us through the settlement flow (`domains/logistics/cod-settlement.md`); otherwise drop-ship items are prepaid only.

### Advanced — adds

- Routing among several suppliers by landed cost, SLA score and governorate coverage; the rule is versioned and stored on the line.
- Stock-first: if our own branch has the item, the line ships from stock; otherwise drop-ship. The decision is taken once at confirmation and stored.
- Returns: by agreement the customer ships to the supplier (supplier credit expected) or to us (then a normal receipt at the drop-ship cost into our stock).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Feed says 5, we already sent 4 since that feed, customer orders 2 | `409 OUT_OF_STOCK` (5 − 4 < 2) |
| Feed last updated 9 hours ago | Item not sellable until a fresh feed arrives; storefront shows out of stock |
| New feed reports 10 at 14:00; our orders of 3 were sent at 13:50, 2 at 14:05, and 1 confirmed but not sent yet | `Quantity` 10, `Committed` 3 (the 2 sent after the feed plus the 1 unsent) |
| Supplier rejects the order after payment | Re-route to the next supplier, or cancel the line and refund; the customer is told; no stock was ever touched |
| Supplier misses the 24-hour acceptance SLA | Same as a rejection; the late acceptance after re-routing is refused by the portal (`409 INVALID_STATE`) |
| Supplier portal user opens another supplier's order id | `404` |
| Order confirmation retried after a timeout | Unique `(TenantId, OrderLineId)` and the outbox `DedupeKey`: one supplier order, sent once |
| Supplier cost rose above our price since the listing was published | `409 NEGATIVE_MARGIN` at confirmation unless the item allows it |
| Data at 100× (50 suppliers, 2M feed rows refreshed hourly) | Feeds loaded by `COPY` into a staging table and applied with one `UPDATE … FROM` per supplier (`backend/data/bulk-upsert-copy.md`); sales hit `SupplierAvailability` by primary key |
| Twice / parallel: two customers buy the last unit of the feed | Guarded `Committed` update: one succeeds, the other gets `409 OUT_OF_STOCK` |
| Twice / parallel: shipment webhook delivered twice | `ProcessedWebhooks` unique key absorbs it; one cost entry by its source key |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmDropShipLines(Tx: Tx, Ctx: Ctx, OrderId: string, Lines: { OrderLineId: string; SupplierId: string; VariantId: string; Quantity: number; UnitCostMinor: bigint }[], Now: Date) {
  const Fresh = new Date(Now.getTime() - 6 * 3_600_000)
  for (const L of [...Lines].sort((A, B) => (A.SupplierId + A.VariantId).localeCompare(B.SupplierId + B.VariantId))) {
    const Held = await Tx.update(SupplierAvailability).set({ Committed: sql`${SupplierAvailability.Committed} + ${L.Quantity}` })
      .where(and(eq(SupplierAvailability.TenantId, Ctx.TenantId), eq(SupplierAvailability.SupplierId, L.SupplierId), eq(SupplierAvailability.VariantId, L.VariantId),
        sql`${SupplierAvailability.Quantity} - ${SupplierAvailability.Committed} >= ${L.Quantity}`, gt(SupplierAvailability.ReportedAt, Fresh)))
      .returning({ VariantId: SupplierAvailability.VariantId })
    if (Held.length === 0) throw new AppError("OUT_OF_STOCK", 409, { OrderLineId: L.OrderLineId })
  }
  const Inserted = await Tx.insert(DropShipOrders).values(Lines.map((L) => ({
    TenantId: Ctx.TenantId, OrderId, OrderLineId: L.OrderLineId, SupplierId: L.SupplierId, VariantId: L.VariantId,
    Quantity: L.Quantity, CostMinor: L.UnitCostMinor * BigInt(L.Quantity), Status: "PendingSend", CommittedAt: Now,
  }))).onConflictDoNothing().returning({ Id: DropShipOrders.Id, SupplierId: DropShipOrders.SupplierId })
  await EnqueueMany(Tx, Ctx.TenantId, Inserted.map((D) => ({ Name: "SendDropShipOrder", Data: { DropShipOrderId: D.Id, SupplierId: D.SupplierId }, DedupeKey: "DropShip:" + D.Id })))
  return Inserted.length
}
```

Runs inside the order-confirmation transaction, after payment or COD confirmation. Lines are held in a fixed order so two orders for the same items cannot deadlock. A retried confirmation inserts nothing (unique `OrderLineId`) and enqueues nothing; it also must not hold twice, so the caller's idempotency key stops the retry before this function (`backend/reliability/idempotency.md`). `SentAt` stays null until the send job gets the supplier's acknowledgement, so a feed taken between commit and send cannot release those units. `UnitCostMinor` comes from `supplier-price-lists.md` on the server, never from the client.

Other stacks: Shopify and WooCommerce dropship apps keep supplier stock as a separate "location"; the same rules apply, especially no stock movement and feed staleness.

## Verify

- [ ] `[M]` A drop-ship sale writes no `StockMovements` row and changes no `StockLevels`.
- [ ] `[M]` The supplier payload contains no customer email or payment data.
- [ ] `[S]` A stale feed makes the item unsellable; a fresh one restores it.
- [ ] `[S]` Retried confirmation creates one supplier order and one outbox job.
- [ ] `[S]` Cost of sales is posted once per drop-ship order at shipment confirmation.
- [ ] `[A]` A rejection re-routes to the next supplier and keeps the customer's order.

## Pitfalls

- **Receiving and selling a phantom stock row for drop-ship items** → stock and value reports show goods we never had → no ledger for drop-ship lines.
- **Calling the supplier API inside the order transaction** → slow checkouts and orders sent for rolled-back payments → outbox after commit.
- **Trusting the feed without counting our own recent orders** → every popular item oversells between syncs → `Committed` since the feed.
- **Sending the full customer record** → personal data leaked to every supplier → ship-to only.

## Related

`domains/inventory/supplier-price-lists.md` · `domains/commerce/split-shipments-fulfilment.md` · `domains/commerce/channel-inventory-sync.md` · `domains/logistics/cod-settlement.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/general-ledger.md` · `backend/reliability/background-jobs.md` · `backend/workflows/sla-timers.md`
