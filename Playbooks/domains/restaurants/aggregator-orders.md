# Aggregator orders in the restaurant's books

- **Situation:** talabat and other app orders inside the restaurant's own POS, sales and stock: the cashier types tablet orders by hand ("اوردر طلبات رقم …"), the same order typed twice, commission and the app's discounts in the sales report, rider-collected cash, "طلبات خصمت 60 جنيه عشان البطاطس ناقصة" a week later, cancellations after cooking, channel prices higher than dine-in, iftar rush on the apps.
- **Skip when:** the integration mechanics (receiving, verifying, accepting, status push, menu push, settlement import) are the question: `integrations/delivery-aggregators-talabat.md`; our own delivery orders: `domains/restaurants/delivery-orders-zones.md`.
- **Decision:** every aggregator order, integrated or typed by hand, is one POS order with `Channel`, `ConnectionId` and the aggregator's order id under a unique `(TenantId, ConnectionId, AggregatorOrderId)`, so it exists once whichever path created it; it keeps the totals as the aggregator charged them, carries no service charge, consumes stock like any order and posts to the business date of acceptance, and every later money effect (commission, compensations for complaints, cancellation charges) is an append-only adjustment row on the date it is known, matched by the aggregator's ids and never a re-opened order. Report layout, accounting treatment of commission and discounts, and codes are the owner's and the accountant's; dedup by the aggregator's id, totals as charged and append-only adjustments are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Tablet orders typed into the POS with the aggregator's order id |
| Standard | Integrated orders, channel prices, statement adjustments matched per order, sales and net-after-commission reports |
| Advanced | Several aggregators and brands, scheduled orders, acceptance and prep-time KPIs |

## Rules

### Minimum — always, never cut

- `Orders` gets `Channel` (`Talabat`, `Other`…), `ConnectionId` and `AggregatorOrderId`; unique `(TenantId, ConnectionId, AggregatorOrderId) WHERE "AggregatorOrderId" IS NOT NULL` covers both integrated and hand-typed orders, so a duplicate entry → `409 AGGREGATOR_ORDER_EXISTS` with the existing order.
- Hand-typed orders require the aggregator's order id (format checked per connection, e.g. digits only, length bounds) and the totals from the tablet; lines are picked from our menu with the channel price, and a difference from the tablet total is stored as `ChannelDifferenceMinor`, never forced into line prices.
- Integrated orders keep the aggregator's totals as charged (`integrations/delivery-aggregators-talabat.md`); no service charge on this channel unless a dated rule says otherwise (`domains/restaurants/tips-service-charge.md`).
- Payment type per order: `PaidToAggregator` (online or rider cash) is a receivable from the aggregator, never cash in our drawer; only cash our own driver collects enters our cash ledgers (`domains/restaurants/cash-drawer-shifts.md`, `domains/logistics/driver-cash-wallets.md`).
- Every query filters `TenantId` and the user's branches; the connection belongs to one branch and brand, so its orders never land elsewhere.

### Standard — adds

- `BusinessDate` is the open shift's date at acceptance; stock is consumed at send like any order (`domains/restaurants/recipes-stock.md`).
- Discounts are split into aggregator-funded (not our discount: the receivable includes it) and restaurant-funded (our discount); commission and fees are not a reduction of sales but adjustments in settlement; the exact accounting and VAT treatment of each, and who issues the e-receipt for app orders, are dated rules confirmed with the owner's accountant.
- `AggregatorAdjustments (TenantId, ConnectionId, StatementLineId, AggregatorOrderId, OrderId, Kind, AmountMinor, BusinessDate)` unique `(TenantId, ConnectionId, StatementLineId)`; kinds `Commission`, `Compensation` (missing item, late order), `CancellationCharge`, `Other`; posted on the business date the statement is imported, linked to our order when found, else kept unmatched for review.
- A compensation for a missing item does not void or refund the closed order; it is an adjustment row plus, if the item really was not made, a stock reversal the kitchen confirms.
- Cancellation by the aggregator before acceptance: no sale; after cooking: the order is voided with the aggregator's reason and the food recorded as waste (`domains/restaurants/waste-kitchen-inventory.md`); who pays is decided by the statement line, never assumed.
- Reports: sales by channel at charged prices; "net from aggregator" = charged − commission − fees − compensations + aggregator-funded discounts, from adjustments by settlement period.

### Advanced — adds

- Scheduled orders (ordered at 15:00 for iftar at 17:12) are accepted at once but fired to the kitchen at `PromisedAt − PrepMinutes` from a delayed job.
- KPIs per store: acceptance rate, rejections by reason, prep-time accuracy and cancellations after cooking, because aggregators rank stores on them.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cashier types talabat order 88231 twice | Second save → `409 AGGREGATOR_ORDER_EXISTS` with the first order's number; one kitchen ticket |
| Cashier typed it by hand, then the integration delivers the same id | Unique key matches: no second order; the integration links to the existing one and records the difference in totals for review |
| Same order id from two different aggregators | Different `ConnectionId`: two distinct orders |
| Tablet total 245.00, our channel menu prices sum to 250.00 | Order total 245.00 as charged; `ChannelDifferenceMinor` −5.00 in the channel price report |
| Statement a week later deducts 60.00 compensation for missing fries | Adjustment row on today's business date linked to the order; the closed order and its day are unchanged |
| The same statement file imported twice | Unique `(TenantId, ConnectionId, StatementLineId)`: no new adjustment rows |
| Statement line for an order id we never received | Kept as unmatched adjustment, flagged for review; never attached to a guessed order |
| Rider-collected cash 300.00 on a talabat order | Receivable from the aggregator; the drawer's expected cash unchanged |
| Cashier of branch A opens a branch B aggregator order id | `404 ORDER_NOT_FOUND`; branch scope in the `WHERE` |
| Data at 100×: 60,000 app orders a month across 40 branches, monthly statements | Adjustments inserted in batches of 1,000 with `ON CONFLICT DO NOTHING`; matched by the unique order key in one join, not per line; reports aggregate by `(ConnectionId, BusinessDate)` |
| Twice / parallel: hand entry and integration create the same order at the same second | Both insert under the unique index; one wins, the other gets the conflict and returns the existing order |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ImportStatementLines(TenantId: string, ConnectionId: string, BusinessDate: string, Lines: TStatementLine[]) {
  if (Lines.length === 0 || Lines.length > 1_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "out_of_range", Params: { Max: 1000 } }])
  return db.transaction(async (Tx) => {
    const Ids = [...new Set(Lines.map((L) => L.AggregatorOrderId).filter((Id): Id is string => Id !== null))]
    const Known = Ids.length
      ? await Tx.select({ Id: Orders.Id, AggregatorOrderId: Orders.AggregatorOrderId }).from(Orders)
          .where(and(eq(Orders.TenantId, TenantId), eq(Orders.ConnectionId, ConnectionId), inArray(Orders.AggregatorOrderId, Ids)))
      : []
    const ByExternal = new Map(Known.map((O) => [O.AggregatorOrderId, O.Id]))
    const Inserted = await Tx.insert(AggregatorAdjustments).values(Lines.map((L) => ({
      TenantId, ConnectionId, StatementLineId: L.StatementLineId, AggregatorOrderId: L.AggregatorOrderId,
      OrderId: L.AggregatorOrderId ? ByExternal.get(L.AggregatorOrderId) ?? null : null,
      Kind: L.Kind, AmountMinor: L.AmountMinor, BusinessDate,
    }))).onConflictDoNothing().returning({ Id: AggregatorAdjustments.Id, OrderId: AggregatorAdjustments.OrderId })
    const Unmatched = Inserted.filter((R) => R.OrderId === null).length
    if (Unmatched) await Enqueue(Tx, TenantId, "Aggregator.UnmatchedAdjustments", { ConnectionId, Count: Unmatched })
    return { Inserted: Inserted.length, Unmatched }
  })
}
```

`TStatementLine` comes from the connection's parser with amounts already in signed minor units and kinds mapped from the aggregator's labels; the connection was loaded through the tenant and branch scope before this call. A re-import inserts nothing because every line hits the unique `(TenantId, ConnectionId, StatementLineId)`. The integration keeps its own `AggregatorOrders` row (`integrations/delivery-aggregators-talabat.md`) and creates the POS order under the same unique key: a `23505` on `Orders` (read with `PgCode` (`backend/data/advisory-locks.md`)) means the other path won, so it links to that order instead of failing.

## Verify

- [ ] `[M]` The same aggregator order id typed twice, or typed and then received, yields one order and one kitchen ticket.
- [ ] `[M]` Rider-collected cash never changes the drawer's expected cash.
- [ ] `[S]` Re-importing a statement adds no rows; unmatched lines are flagged.
- [ ] `[S]` A compensation leaves the original day's sales unchanged and shows on the import date.
- [ ] `[A]` A scheduled iftar order reaches the kitchen at `PromisedAt − PrepMinutes`.

## Pitfalls

- **Hand-typed orders without the aggregator's id** → duplicates and nothing to match statements against → required id under the unique key.
- **Recording commission as a discount on the order** → sales and VAT base understated → settlement adjustments per the accountant.
- **Re-opening closed orders for compensations** → closed days and Z reports change → adjustment rows on the import date.

## Related

`integrations/delivery-aggregators-talabat.md` · `domains/restaurants/pos-orders.md` · `domains/restaurants/cloud-kitchen-brands.md` · `domains/restaurants/waste-kitchen-inventory.md` · `domains/fintech/reconciliation.md` · `domains/restaurants/cash-drawer-shifts.md`
