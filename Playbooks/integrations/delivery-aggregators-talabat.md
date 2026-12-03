# Delivery aggregators (talabat and similar)

- **Situation:** talabat (or Elmenus, Mrsool, an aggregator hub such as Deliverect) orders should drop into our restaurant POS and kitchen instead of a separate tablet, "اوردرات طلبات بتتكتب يدوي على الكاشير", auto-accept, an order rejected because nobody accepted it in time, menu items and prices out of sync with the app, items marked unavailable, the weekly aggregator statement that never matches our sales.
- **Skip when:** staff keep using the aggregator's own tablet and enter nothing in our POS (then only reconcile the weekly statement against a sales report), or the restaurant only takes direct orders. Our own delivery dispatch: `domains/logistics/delivery-assignment.md`; menu structure: `domains/restaurants/menu-modifiers.md`.
- **Decision:** each aggregator account (per brand or branch) is a connection whose adapter follows the aggregator's POS integration (talabat is part of Delivery Hero, whose POS integration sends orders through its Integration Middleware to a "plugin" we build: confirm the current talabat onboarding and docs); an incoming order is verified, recorded once by `(ConnectionId, AggregatorOrderId)`, turned into a normal POS order with `Channel = 'Talabat'` and the aggregator's totals as charged, accepted automatically or by staff inside the platform's deadline, and its later statuses go back through the adapter; our menu is the source of the aggregator menu, mapped item by item. Names are defaults when the project has none; idempotent order creation, the tenant and branch from the connection, and never dropping a paid order are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch on one aggregator: order in, idempotent create, kitchen ticket, accept and status back |
| Standard | Several branches and aggregators: item mapping table, availability and busy-mode push, cancellation handling, weekly settlement reconciliation |
| Advanced | Brands across many branches, menu publishing per channel with channel prices, hub (Deliverect-style) or direct integrations side by side |

## Rules

### Minimum — always, never cut

- Incoming order notifications are verified with the aggregator's documented scheme (signature, token or IP allowlist, whichever they provide), recorded in `ProcessedWebhooks` unique `(Provider, ConnectionId, EventId)`, and processed in a job (`security/incoming-webhook-verification.md`); a scheme with no signature means the job re-fetches the order from the aggregator's API before acting.
- `AggregatorOrders (TenantId, ConnectionId, BranchId, AggregatorOrderId, OrderId, Status, AcceptBy, Raw)` unique `(TenantId, ConnectionId, AggregatorOrderId)`; the POS order is created in the same transaction, so a redelivery never makes a second order or a second kitchen ticket.
- The branch comes from the connection's vendor mapping (`AggregatorVendors (ConnectionId, ExternalVendorId, BranchId)`), never from text in the payload; an unknown vendor id is an anomaly, not a default branch.
- A paid aggregator order is never dropped: an unmapped item becomes a line `Unmapped` with the aggregator's name, price and modifiers, printed on the kitchen ticket and flagged for the cashier to map.
- Totals are stored as the aggregator charged them (items, modifiers, delivery fee, discounts split into aggregator-funded and restaurant-funded), in minor units (`backend/data/money.md`); our menu price differing from the channel price is recorded, never "corrected".
- Payment type is explicit: paid online to the aggregator, cash collected by the aggregator's rider, or cash collected by our own driver; only the last enters our cash drawer (`domains/restaurants/cash-drawer-shifts.md`).
- Customer phone numbers and addresses from the aggregator are used for this delivery only, masked after it, and never added to our marketing lists unless the aggregator's terms and the customer's consent allow it.

### Standard — adds

- Accept deadline: each order stores `AcceptBy` from the platform's rule; auto-accept is a branch setting; when it is off, the POS rings and shows a countdown, and an order not accepted 60 seconds before the deadline alerts the branch manager. The accept call is sent from a job after the order commits and retried; a platform that already auto-rejected moves the order to `RejectedByPlatform` and cancels its kitchen ticket.
- Status flow back to the aggregator (accepted, preparation time, ready for pickup, picked up where the restaurant delivers) through the adapter, each from the job that follows our own state change, never from the HTTP handler.
- Cancellations from the aggregator void the order's kitchen tickets (`domains/restaurants/kitchen-tickets.md`); after preparation started, the food is recorded as waste with the aggregator's cancellation reason for the dispute.
- `AggregatorItems (ConnectionId, ExternalItemId, MenuItemId, ModifierMap)`: menu publishing sends our items with channel prices and our ids as the remote codes where the aggregator supports them, so incoming orders map back without guessing.
- Availability: marking an item or a branch unavailable ("86"), or setting busy mode with a longer preparation time, is pushed to every connected aggregator from an Outbox job; failures retry and show on the manager's screen.
- Settlement: weekly or bi-weekly statements are imported as `SettlementLines` per order with commission, fees, aggregator-funded discounts and cash collected by riders, and matched to `AggregatorOrders` (`domains/fintech/reconciliation.md`). Commission rates and the VAT treatment of commission are confirmed with the owner's accountant and stored as dated rows.

### Advanced — adds

- An integration hub (one API for several aggregators) is one more adapter behind the same port; its order ids are mapped with the hub as `Provider`, never mixed with direct talabat ids.
- Per-channel menu versions published on a schedule (breakfast menu until 12:00) and checked against the aggregator's validation result.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same order notification arrives twice, 2 seconds apart | Unique `(TenantId, ConnectionId, AggregatorOrderId)`: one POS order, one kitchen ticket |
| Order contains an item missing from `AggregatorItems` | Order created; the line is `Unmapped` with the aggregator's text and price; kitchen ticket prints it; cashier maps it |
| Nobody accepts within the deadline (auto-accept off, POS PC asleep) | Alert before the deadline; if the platform rejects, the order becomes `RejectedByPlatform` and its kitchen ticket is voided |
| Aggregator cancels after the kitchen started cooking | Kitchen tickets voided; waste recorded with the reason; dispute data kept |
| Order for a branch we marked closed for the day | Created and flagged; the manager decides; availability push failures are shown so this is rare |
| Aggregator total differs from our menu price × quantity | Stored as charged; the difference shows in a channel price report, never changes the customer's total |
| Cross-tenant: a vendor id that is mapped in tenant B's connection arrives at tenant A's endpoint | Vendor lookup is per connection → anomaly, `200` answered, no order in A or B |
| Payload with a 5,000-line order or 10 MB of notes | Rejected by the schema bounds (lines ≤ 200, notes ≤ 500 characters) and recorded as malformed for review |
| Data at 100×: Ramadan iftar, 400 aggregator orders in 15 minutes across 40 branches | Handler records and enqueues in milliseconds; order jobs run per branch with bounded concurrency; kitchen printing is per branch (`integrations/escpos-receipt-printers.md`) |
| Cashier typed the order by hand before the notification arrived | Same `(TenantId, ConnectionId, AggregatorOrderId)` found on `Orders`: linked to that order, no second order or ticket |
| Twice / parallel: staff press "accept" while auto-accept fires | Conditional update `WHERE "Status" = 'Pending'`: one accept call is enqueued; a repeated accept to the platform is harmless |

## Example — Standard, Bun + Drizzle

```ts
export async function CreateAggregatorOrder(TenantId: string, ConnectionId: string, Incoming: TAggregatorOrder) {
  return db.transaction(async (Tx) => {
    const [Vendor] = await Tx.select({ BranchId: AggregatorVendors.BranchId }).from(AggregatorVendors)
      .where(and(eq(AggregatorVendors.TenantId, TenantId), eq(AggregatorVendors.ConnectionId, ConnectionId), eq(AggregatorVendors.ExternalVendorId, Incoming.VendorId)))
    if (!Vendor) throw new AppError("AGGREGATOR_VENDOR_UNKNOWN", 404)
    const [Typed] = await Tx.select({ Id: Orders.Id }).from(Orders)
      .where(and(eq(Orders.TenantId, TenantId), eq(Orders.ConnectionId, ConnectionId), eq(Orders.AggregatorOrderId, Incoming.Id)))
    const OrderId = Typed?.Id ?? uuidv7()
    const [Claimed] = await Tx.insert(AggregatorOrders).values({
      TenantId, ConnectionId, BranchId: Vendor.BranchId, AggregatorOrderId: Incoming.Id, OrderId, Status: "Pending", AcceptBy: Incoming.AcceptBy, Raw: Incoming.Raw,
    }).onConflictDoNothing().returning({ OrderId: AggregatorOrders.OrderId })
    if (!Claimed) return null
    if (Typed) return OrderId
    const Mapped = await MapLines(Tx, TenantId, ConnectionId, Incoming.Lines)
    await InsertPosOrder(Tx, { Id: OrderId, TenantId, BranchId: Vendor.BranchId, Channel: "Talabat", ConnectionId, AggregatorOrderId: Incoming.Id, Lines: Mapped, Totals: Incoming.TotalsMinor, PaymentType: Incoming.PaymentType })
    await SendToKitchen(Tx, TenantId, OrderId)
    if (await AutoAcceptOn(Tx, TenantId, Vendor.BranchId, ConnectionId)) await Enqueue(Tx, TenantId, "Aggregator.Accept", { ConnectionId, OrderId }, `accept:${OrderId}`)
    return OrderId
  })
}
```

An order the cashier already typed by hand (tablet down) carries the same `(TenantId, ConnectionId, AggregatorOrderId)` on `Orders` (`domains/restaurants/aggregator-orders.md`): the notification links to it and creates no second order or ticket. If the cashier saves it in the same second, `InsertPosOrder` hits that unique index, the transaction rolls back and the job's retry links. `TAggregatorOrder` is produced by the adapter's Zod schema from the aggregator's payload (amounts already in minor units, bounded lines and notes). `MapLines` reads `AggregatorItems` for all incoming item ids with one `inArray` query and marks misses `Unmapped`. The job that calls this wraps the `404` into an anomaly row. `SendToKitchen` is the send of `domains/restaurants/kitchen-tickets.md`.

Other stacks: the same tables; Delivery Hero's POS docs describe the plugin model in their own terms, and hubs publish their own SDKs.

## Verify

- [ ] `[M]` Replaying an order notification creates no second order or ticket.
- [ ] `[M]` An order with an unknown item still reaches the kitchen with the item flagged.
- [ ] `[S]` Marking an item unavailable reaches every connected aggregator within a minute in a sandbox.
- [ ] `[S]` A test week's statement reconciles: commission, rider cash and discounts explain every pound.
- [ ] `[A]` A hub order and a direct talabat order with the same external id stay two different orders.

## Pitfalls

- **Recomputing the order from our menu prices** → totals differ from what the customer paid → store as charged.
- **Dropping orders with unmapped items** → a paid customer gets nothing → `Unmapped` lines.
- **Counting aggregator-collected cash in our drawer** → every shift is short → explicit payment type.
- **Accepting from the HTTP handler** → a slow aggregator call times out the notification and it is redelivered → accept from a job.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/kitchen-tickets.md` · `domains/restaurants/menu-modifiers.md` · `domains/fintech/reconciliation.md` · `security/incoming-webhook-verification.md` · `integrations/per-tenant-connections-credentials.md`
