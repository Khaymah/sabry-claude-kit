# Kitchen tickets

- **Situation:** sending order items to the kitchen (ارسال للمطبخ): routing to stations (grill, fryer, bar, desserts), kitchen printers and KDS screens, courses held and fired later, re-fire (اعادة تحضير) of a dropped or wrong plate, an item voided after it was sent, "الطلب اتطبع مرتين في المطبخ".
- **Skip when:** a counter café where the cashier makes everything and nothing is sent anywhere.
- **Decision:** "send" turns the order's unsent lines into one `KitchenTickets` row per station in one transaction, stamping each line's `SentAt`, so a second send finds nothing to send; after `SentAt` a line is never edited or deleted, only voided (which emits a VOID ticket to the same station) or re-fired (a new ticket referencing the original line, no new charge). Printing and screens consume tickets from a queue and retry; they never decide what was sent. Station routing, course rules and statuses the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One kitchen printer, every item goes to it |
| Standard | Several stations, KDS or printers per station, courses, void and re-fire |
| Advanced | High volume, expo screen, prep-time tracking, several kitchens per branch |

## Rules

### Minimum — always, never cut

- Send is one transaction: select lines `WHERE "SentAt" IS NULL AND "Status" = 'Active'` of the locked order, insert tickets, set `SentAt`; no unsent lines → `200` with nothing created.
- After `SentAt`, quantity, modifiers and item are immutable; the API returns `409 LINE_ALREADY_SENT` on edit (`domains/restaurants/pos-orders.md`).
- Tickets print from stored ticket rows (with snapshots of names, modifiers, notes, table, waiter), never from the live order.
- KDS screens and printer agents authenticate with a device credential scoped to one branch (and station); they read and update only that branch's tickets, any other id is `404`.
- A print job carries the ticket id; the printer agent prints a ticket id once and acknowledges; a reprint is an explicit action stamped "REPRINT".

### Standard — adds

- Routing: `BranchStationRoutes (BranchId, ItemId | CategoryId, StationId)`; item route beats category route; unmapped items go to the branch's default station, never dropped. Combo child lines route individually (`domains/restaurants/menu-modifiers.md`).
- `KitchenTicketLines (TicketId, OrderLineId, Kind)` with `Kind` in `New`, `Void`, `Refire`; partial unique index `(TenantId, OrderLineId) WHERE "Kind" = 'New'`, so a line is sent as new once.
- Courses: lines carry `Course`; send fires only courses marked `Fire`; held courses stay unsent until "fire mains".
- Void after send: requires a reason and, by the owner's rule, a manager approval (`domains/restaurants/voids-refunds.md`); creates a VOID ticket to the line's original station; if the station had marked it `Preparing` or `Ready`, the waste is recorded (`domains/restaurants/recipes-stock.md`).
- Re-fire: a new ticket with `Kind = 'Refire'`, a reason (`Dropped`, `Wrong`, `Returned`), the original line id; no new order line and no charge; stock is consumed again as waste.
- Line kitchen status `Sent → Preparing → Ready → Served` updated by the KDS with guarded transitions; out-of-order updates (`Ready` before `Preparing`) are accepted only forward, never backward.
- Printer delivery: a job per ticket in the queue with retries (`backend/reliability/background-jobs.md`); a printer failing for 30 s raises an alert on the POS and shows the ticket on any KDS of that station. A Bluetooth job that failed after bytes were sent is not retried automatically; staff choose reprint (`mobile/bluetooth-printers.md`).

### Advanced — adds

- Expo screen groups a table's tickets across stations and marks the order ready when every line is `Ready`.
- Prep-time stats per item and station from `SentAt` → `ReadyAt`, by business date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Waiter presses "send" twice quickly | First creates the tickets; second finds no unsent lines and creates nothing |
| Burger meal: burger, fries, cola | Three ticket lines: grill, fryer, bar; one ticket per station |
| Item with no route in this branch | Goes to the default station, flagged in the ticket as `Unrouted` |
| Line voided while `Preparing` | VOID ticket to the same station; waste movement; line excluded from totals |
| Line voided before the kitchen saw it (`Sent`, not started) | VOID ticket; stock movement reversed instead of waste, per the owner's rule |
| Plate dropped, re-fire | Refire ticket, no change to the bill, waste recorded with reason `Dropped` |
| Grill printer out of paper | Job retried; POS alert after 30 s; ticket visible on the grill KDS if present; never a second ticket row |
| Station mapping changed while tickets are open | Existing tickets keep their station; new sends use the new mapping |
| KDS of branch A marks a ticket id of branch B `Ready` | Device credential is branch-scoped: `404`, no change |
| Data at 100×: 300 tickets an hour per branch on 6 KDS screens, 300 branches | KDS subscribes per station to new ticket events; queries use index `("TenantId", "StationId", "Status", "SentAt")`; finished tickets archived from the live view |
| Twice / parallel: two terminals send the same table at the same time | Order row locked; the first stamps `SentAt`; the second finds nothing unsent; the partial unique index on `OrderLineId` for `Kind = 'New'` is the backstop |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SendToKitchen(TenantId: string, OrderId: string) {
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.select().from(Orders)
      .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId), eq(Orders.Status, "Open"))).for("update")
    if (!Order) throw new AppError("ORDER_NOT_OPEN", 409)
    const Lines = await Tx.update(OrderLines).set({ SentAt: sql`now()`, KitchenStatus: "Sent" })
      .where(and(eq(OrderLines.TenantId, TenantId), eq(OrderLines.OrderId, OrderId), isNull(OrderLines.SentAt), eq(OrderLines.Status, "Active"), eq(OrderLines.CourseFired, true)))
      .returning()
    if (!Lines.length) return []
    const Routes = await ResolveStations(Tx, Order.BranchId, Lines.map((L) => L.ItemId))
    const ByStation = Map.groupBy(Lines, (L) => Routes.get(L.ItemId) ?? Routes.get("default")!)
    const Tickets = []
    for (const [StationId, StationLines] of ByStation) {
      const [T] = await Tx.insert(KitchenTickets).values({ TenantId, BranchId: Order.BranchId, OrderId, StationId, TableLabel: Order.TableLabel }).returning()
      await Tx.insert(KitchenTicketLines).values(StationLines.map((L) => ({ TicketId: T.Id, OrderLineId: L.Id, Kind: "New", NameSnapshot: L.NameSnapshot, Quantity: L.Quantity })))
      await Enqueue(Tx, TenantId, "PrintKitchenTicket", { TicketId: T.Id })
      Tickets.push(T)
    }
    return Tickets
  })
}
```

The `UPDATE … WHERE "SentAt" IS NULL RETURNING` is the claim: only lines this call stamped get tickets.

## Verify

- [ ] `[M]` Two parallel sends of one order create one ticket per station.
- [ ] `[M]` Editing a sent line returns 409.
- [ ] `[S]` A voided sent line produces a VOID ticket at the original station.
- [ ] `[S]` A re-fire adds no order line and no charge, and records waste.
- [ ] `[A]` Killing the printer agent mid-print and restarting prints each ticket once plus marked reprints only on request.

## Pitfalls

- **Printing straight from the HTTP handler** → printer down = lost order → ticket rows plus a queued job.
- **Deleting a sent line** → the kitchen cooks food nobody pays for and no one knows why → void ticket and waste.
- **Re-fire as a new order line** → the customer is charged twice → refire ticket with no line.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/voids-refunds.md` · `domains/restaurants/recipes-stock.md` · `domains/restaurants/receipts.md` · `backend/reliability/background-jobs.md` · `architecture/events-side-effects.md`
