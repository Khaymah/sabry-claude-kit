# One system for shops and the online store

- **Situation:** a retailer with branches and an online store on one system (اونلاين والفروع على سيستم واحد): one catalog and customer, online stock taken from branches, order online and pick up in a branch, pay at pickup, ship from a store, return an online order in a shop, the same gift card and loyalty everywhere, "the site sold the last piece the shop sold an hour ago", "the branch refunded cash for an online card order".
- **Skip when:** marketplaces and external storefronts (`domains/commerce/channel-inventory-sync.md`); several brands or currencies (`domains/commerce/multi-store-multi-currency.md`); choosing which warehouse ships (`domains/inventory/multi-warehouse-allocation.md`).
- **Decision:** there is one `Orders` table with `Channel` (`Pos`, `Online`) and one stock ledger per branch: online orders reserve stock at a branch or warehouse flagged `SellsOnline` with that branch's `OnlineBuffer` kept for walk-in customers, the shop sells from `Quantity − Reserved`, and every hand-over (pickup, ship-from-store, in-store return) moves stock with the same `MoveStock` at the branch where the goods physically are; prices come from one resolver with the online store as its own branch, and money goes back to the tender that took it regardless of where the customer stands. Which branches sell online, buffers, pickup windows and cross-channel return rules are the owner's; one ledger, one resolver and refund-to-original-tender are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One shop plus a site, stock shared, online orders shipped from the shop |
| Standard | Several branches, click and collect, pay at pickup, in-store returns of online orders, shared loyalty and gift cards |
| Advanced | Ship-from-store at scale, offline tills, hundreds of branches, endless aisle (order online from inside the shop) |

## Rules

### Minimum — always, never cut

- One `Customers` row per tenant identified by normalised phone (`domains/commerce/customer-accounts.md`); POS and online attach the same customer, so history, loyalty, store credit and account balances are one.
- One stock ledger: online never keeps its own quantity. Online availability = `Σ max(0, Quantity − Reserved − OnlineBuffer)` over branches with `SellsOnline` (`domains/inventory/multi-warehouse-allocation.md`); in-store sales ignore the buffer but never take reserved units (`domains/inventory/stock-ledger.md`).
- Online orders reserve at placement at the allocated branch; the reservation converts to a `Sale` movement at that branch when the goods leave it (shipped or handed over), never at another branch.
- The online store is a branch of its own price zone, so `ResolvePrice` gives online and shop prices from the same dated rows (`domains/retail/branch-pricing.md`); a shop price is never charged online or the reverse unless the zones say so.
- `Orders.Channel` and `FulfilBranchId` are set by the server; a branch user sees online orders only for branches in his scope (`backend/auth/scoped-access.md`); another branch's order → `404`.
- Refunds go to the original tender (`RefundAllocations`, `backend/data/money.md`): an online card payment is refunded through the gateway even when the return happens in a shop; the shop drawer pays cash only for cash or COD money, from today's shift.

### Standard — adds

- Click and collect: the customer picks a branch; place-order reserves there (no stock → `409 OUT_OF_STOCK` for that branch with the branches that have it); `Status` goes `Processing → ReadyForPickup` when staff pick the items into a hold bin; the customer gets a random 8-character `PickupCode` (stored as an HMAC) and the order's `TrackingToken` link (`domains/commerce/order-notifications.md`).
- Pickup at the till: the cashier scans the code; the server finds the order by `(TenantId, FulfilBranchId, PickupCodeHash)`, checks `ReadyForPickup`, converts the reservations, writes `Sale` movements and closes the order; an unpaid (pay-at-pickup) order collects tenders through the POS close flow (`domains/retail/pos-sale-flow.md`) on today's shift.
- Pickup window (default 3 days, Cairo end of day): uncollected orders are cancelled through `ChangeStatus`, reservations released, prepaid amounts refunded to the original tender.
- In-store return of an online order: the shop finds it by order number or tracking token, uses the online returns rules (`domains/commerce/returns.md`), restocks to the shop's branch, and refunds by tender as above; the online order moves to `PartiallyReturned` or `Returned`.
- Ship-from-store: allocated branches get a pick list with an SLA; a missed SLA re-allocates (`domains/inventory/multi-warehouse-allocation.md`).
- Gift cards, store credit and loyalty use one ledger each for both channels (`domains/commerce/gift-cards.md`, `domains/commerce/store-credit.md`, `domains/commerce/loyalty-points.md`).
- Numbering: online `OrderNumber` and shop `ReceiptNo` are separate series; reports split by `Channel` and by `FulfilBranchId`.

### Advanced — adds

- Offline tills (`domains/restaurants/offline-pos.md`) can oversell units reserved online; the buffer reduces it and a sync that drives `Quantity − Reserved` below zero flags the online order for re-allocation, never cancels the shop sale.
- Endless aisle: a shop cashier places an online order for home delivery from another branch, `Channel = 'Online'`, `SoldAtBranchId` for commission.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Branch has 2 units, `OnlineBuffer` 1, online customer wants 2 | Online sees 1 available at that branch; the order allocates 1 there and 1 elsewhere or gets `409 OUT_OF_STOCK` |
| Shop tries to sell a unit reserved for a click-and-collect order | Guard `Quantity − Reserved >= q` fails; the till shows "reserved for online order"; with `AllowNegative` the sale goes through and the online order is flagged for re-allocation |
| Customer arrives with a pickup code at the wrong branch | `404 PICKUP_NOT_FOUND` there; the code is scoped to the fulfilment branch |
| Pickup code used twice | First pickup moves the order to `Completed`; the second scan gets `409 ORDER_NOT_READY` |
| Online card order returned in a shop | Refund through the gateway with the refund id as key; the drawer pays nothing |
| Online COD order returned in a shop | Cash refund from the shop's open shift (`PostCash Refund`), restock at that shop |
| Shop price 199.00, online zone price 189.00, customer shows the site at the till | Till charges the shop price; matching the site is a price override with a reason (`domains/retail/price-override-permissions.md`) |
| Pickup not collected in 3 days | Cancelled at the end of day 3 Cairo time; stock released; prepaid amount refunded |
| Data at 100×: 300 branches, 20,000 online orders a day | Availability from the `ChannelAvailability` cache bumped in the movement transaction; pickup lookup on unique `(TenantId, FulfilBranchId, PickupCodeHash)`; pick lists per branch by `(FulfilBranchId, Status)` |
| Twice / parallel: two cashiers scan the same pickup code | The guarded `ReadyForPickup → Completed` update lets one through; the other gets `409 ORDER_NOT_READY`, stock moves once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CompletePickup(Ctx: TPosCtx, PickupCode: string, PickupKey: string) {
  if (!/^[A-Z0-9]{8}$/.test(PickupCode)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "PickupCode", Code: "invalid_format" }])
  const CodeHash = new Bun.CryptoHasher("sha256", PickupKey).update(`${Ctx.TenantId}:${PickupCode}`).digest("hex")
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.select().from(Orders)
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.FulfilBranchId, Ctx.BranchId), eq(Orders.PickupCodeHash, CodeHash))).for("update")
    if (!Order) throw new AppError("PICKUP_NOT_FOUND", 404)
    if (Order.Status !== "ReadyForPickup") throw new AppError("ORDER_NOT_READY", 409, { Status: Order.Status })
    if (Order.PaidMinor < Order.TotalMinor) throw new AppError("PAYMENT_INCOMPLETE", 409, { RemainingMinor: String(Order.TotalMinor - Order.PaidMinor) })
    const Lines = await Tx.select({ ProductId: OrderLines.ProductId, Qty: sql<number>`SUM(${OrderLines.Quantity})`.mapWith(Number) }).from(OrderLines)
      .where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.OrderId, Order.Id), eq(OrderLines.Status, "Active")))
      .groupBy(OrderLines.ProductId).orderBy(OrderLines.ProductId)
    for (const L of Lines) {
      await ConvertReservation(Tx, { TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, ProductId: L.ProductId, OwnerId: Order.Id, Quantity: L.Qty, ReferenceType: "OnlineOrder", UserId: Ctx.UserId })
    }
    await ChangeStatus(Tx, Ctx.TenantId, Order.Id, "Completed", Ctx.UserId, new Date(), "PickedUp")
    return Order.Id
  })
}
```

`ConvertReservation` is the convert step of `domains/inventory/reservations.md`: it marks the order's `Active` reservation `Converted` with the `Status = 'Active'` guard, writes the `Sale` movement (unique per reference, so a retry inserts nothing) and lowers `Quantity` and `Reserved` together in one `UPDATE`; calling `MoveStock` as well would take the stock twice; `ChangeStatus` is the guarded transition of `domains/commerce/order-state-machine.md` with `ReadyForPickup → Completed` added to its map. A pay-at-pickup order first takes tenders through the POS flow, which raises `PaidMinor` before this runs. The code is stored as an HMAC with a server key (`security/secrets.md`), never in clear, and rate-limited per till (`backend/reliability/rate-limit.md`).

Other stacks: any ORM; the order lock, the reservation conversion and the movement must share one transaction.

## Verify

- [ ] `[M]` After any mix of shop and online sales, `SUM(Delta)` per branch equals `StockLevels.Quantity` and online never has its own quantity.
- [ ] `[M]` A reserved click-and-collect unit cannot be sold at the till without the negative-stock flag path.
- [ ] `[S]` An online card order returned in a shop is refunded to the card and the drawer's expected cash is unchanged.
- [ ] `[S]` Two scans of one pickup code move stock once.
- [ ] `[A]` An offline till that oversold a reserved unit flags the online order for re-allocation after sync.

## Pitfalls

- **A separate "online stock" number** → drifts from the shelves within days → one ledger plus buffers.
- **Stock moved at the warehouse that took the order instead of where goods left** → both branches' counts wrong → move at the fulfilling branch.
- **Cash refunds in shops for card orders** → drawer short and gateway refund later doubled → original tender.
- **Pickup by order number alone** → anyone with a receipt photo collects the goods → hashed pickup code scoped to the branch.

## Related

`domains/inventory/multi-warehouse-allocation.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/reservations.md` · `domains/retail/pos-sale-flow.md` · `domains/retail/branch-pricing.md` · `domains/commerce/returns.md` · `domains/commerce/channel-inventory-sync.md` · `domains/commerce/order-state-machine.md`
