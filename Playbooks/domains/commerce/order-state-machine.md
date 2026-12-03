# Order state machine

- **Situation:** order statuses, "cancel an order", "mark as shipped", status changes from admin, courier or payment webhook, "order stuck in a wrong status".
- **Skip when:** the order has two states only (open/closed) and no side effects.
- **Decision:** one table of allowed transitions in code; every change is a guarded `UPDATE … WHERE Status = expected`; an illegal or lost-race transition is `409`; side effects happen in the same transaction or through an outbox row; every change writes a history row.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Few statuses, one actor (admin) |
| Standard | Payments, stock, notifications, couriers or several actors |
| Advanced | Partial fulfilment, split shipments, several warehouses |

## Rules

### Minimum — always, never cut

- Statuses are a closed set (Postgres enum or `CHECK`); the allowed transitions live in one map `Transitions[From] = [To…]`, never scattered `if`s.
- Change status only with `UPDATE "Orders" SET "Status" = $to WHERE "Id" = $id AND "TenantId" = $t AND "Status" = $from RETURNING`. No row back → re-read: order missing → 404; status differs → `409 INVALID_TRANSITION` with the current status (defaults; keep the project's codes).
- Never `SELECT` the status, check in JS, then `UPDATE` (`backend/data/concurrency.md`).
- Terminal statuses (`Cancelled`, `Refunded`) have an empty transition list; `Completed` closes fulfilment but still allows `Returned` or `PartiallyReturned` inside the return window (`domains/commerce/returns.md`); reopening is a new order or an explicit admin action with its own row in the map.
- Who may trigger each transition is checked at the edge (`backend/auth/rbac.md`); a customer can only cancel their own order, only from allowed statuses.

### Standard — adds

- Each transition writes `OrderStatusHistory(OrderId, FromStatus, ToStatus, ActorId, Reason, CreatedAt)` in the same transaction; history is append-only.
- Side effects ride the transition: stock return and payment refund request in the same transaction; email, SMS and courier calls go through an outbox row read by a job (`backend/reliability/background-jobs.md`), never inline.
- The side-effect row carries a unique key built from the history row (`<HistoryId>:<Effect>`), so a retried transaction never repeats it while a status that legitimately recurs (`PartiallyReturned` → `PartiallyReturned`) still notifies each time; the guarded update is what stops a replayed event.
- Webhook-driven transitions (payment, courier) map the event to a target status and go through the same guarded function; an event for an earlier state than current is ignored and logged, not an error.
- Timestamps per milestone (`PaidAt`, `ShippedAt`, `DeliveredAt`) are set by the transition, `COALESCE` so a replay never overwrites.
- Unpaid paths: `Pending → Processing` is allowed only for a COD order with `"ConfirmationStatus" IN ('Confirmed', 'Auto')` (`domains/commerce/cod-order-confirmation.md`, else `409 CONFIRMATION_REQUIRED`) or a pay-at-pickup order (`"PaymentMethod" = 'PayAtPickup'`); prepaid orders go `Pending → Paid → Processing`. Click and collect runs `Processing → ReadyForPickup → Completed`; the pickup step takes tenders first, so `Completed` needs `PaidMinor >= TotalMinor` (`domains/commerce/unified-pos-ecommerce.md`).
- `Orders.BalanceDueMinor bigint NOT NULL DEFAULT 0` is set by an edit that raises a paid order's total (`domains/commerce/order-editing.md`); while it is above zero fulfilment is held: the guard of `→ Processing` also requires `"BalanceDueMinor" = 0`, else `409 BALANCE_DUE`.

### Advanced — adds

- Fulfilment state lives per shipment, order status derives from its shipments in one function.
- Transition table is data (`OrderTransitions` table) when owners edit workflows; changes are audited (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cancel a shipped order | `409 INVALID_TRANSITION` (default code); the project's existing code wins; the customer is pointed to returns |
| Admin cancels while the courier webhook says "shipped" at the same instant | One guarded `UPDATE` wins; the loser gets `409` (admin) or is ignored and logged (webhook) |
| Payment webhook arrives after the order was cancelled | Order stays `Cancelled`; a refund request is created for the payment, never silently dropped |
| Webhook "delivered" arrives before "shipped" | Accepted if the map allows `Paid → Delivered`, else parked in a pending-events table and replayed when the earlier state lands |
| Status in old rows not in the new enum | Migration maps each to a valid status first; the `CHECK` is added `NOT VALID`, then validated |
| Email provider down at transition time | Transition commits; the outbox row retries; the order is never rolled back for a notification |
| Cancel after partial refund | Allowed only if the map says so; refund amounts are summed from refund rows, never assumed full |
| Data at 100×: 50M history rows, 200 transitions/s | Indexed `(OrderId, CreatedAt)`; the admin timeline is keyset-paginated, 50 per page; the transition locks one order row for a few milliseconds; old history partitioned by month |
| Twice / parallel: customer double-clicks "Cancel" | First flips status and returns stock; second matches no row, re-read shows `Cancelled`, returned as `409` or as idempotent success when the target equals the current status |
| Bulk status change of up to 1,000 orders (more → `400`) | One guarded `UPDATE … WHERE "TenantId" = $t AND inArray("Id", ids) AND "Status" IN (allowed from) RETURNING "Id"`, then one `INSERT … SELECT` for the history and outbox rows of the returned ids; the response lists applied and skipped ids |
| Customer cancels another customer's order id | `404 ORDER_NOT_FOUND`; the customer route adds `CustomerId = $actor` to the guard and the re-read, so the order's existence is not revealed |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Transitions: Record<TOrderStatus, TOrderStatus[]> = {
  Pending: ["Paid", "Processing", "Cancelled"],
  Paid: ["Processing", "Cancelled", "Refunded"],
  Processing: ["Shipped", "ReadyForPickup", "Cancelled"],
  ReadyForPickup: ["Completed", "Cancelled"],
  Shipped: ["Delivered", "Returned"],
  Delivered: ["PartiallyReturned", "Returned", "Completed"],
  Completed: ["PartiallyReturned", "Returned"],
  PartiallyReturned: ["PartiallyReturned", "Returned", "Refunded"],
  Returned: ["Refunded"],
  Cancelled: [],
  Refunded: [],
}

export async function ChangeStatus(Tx: TTx, TenantId: string, OrderId: string, To: TOrderStatus, ActorId: string, Now: Date, Reason?: string) {
  const From = (Object.keys(Transitions) as TOrderStatus[]).filter((S) => Transitions[S].includes(To))
  const Changed = await Tx.execute<{ FromStatus: TOrderStatus }>(sql`
    WITH Old AS (
      SELECT "Id", "Status" FROM "Orders"
      WHERE "Id" = ${OrderId} AND "TenantId" = ${TenantId} AND ${inArray(sql`"Status"`, From)}
        AND (${To} <> 'Processing' OR "BalanceDueMinor" = 0)
        AND (${To} <> 'Processing' OR "Status" <> 'Pending' OR "PaymentMethod" = 'PayAtPickup'
          OR ("PaymentMethod" = 'COD' AND "ConfirmationStatus" IN ('Confirmed', 'Auto'))) FOR UPDATE
    )
    UPDATE "Orders" O SET "Status" = ${To}, "UpdatedAt" = ${Now.toISOString()}::timestamptz
    FROM Old WHERE O."Id" = Old."Id"
    RETURNING Old."Status" AS "FromStatus"`)
  if (Changed.length === 0) {
    const [Current] = await Tx.select({ Status: Orders.Status, BalanceDueMinor: Orders.BalanceDueMinor, PaymentMethod: Orders.PaymentMethod }).from(Orders).where(and(eq(Orders.Id, OrderId), eq(Orders.TenantId, TenantId)))
    if (!Current) throw new AppError("ORDER_NOT_FOUND", 404)
    if (To === "Processing" && Current.BalanceDueMinor > 0n && From.includes(Current.Status)) throw new AppError("BALANCE_DUE", 409, { BalanceDueMinor: String(Current.BalanceDueMinor) })
    if (To === "Processing" && Current.Status === "Pending" && Current.PaymentMethod === "COD") throw new AppError("CONFIRMATION_REQUIRED", 409)
    throw new AppError("INVALID_TRANSITION", 409, { Current: Current.Status, Requested: To })
  }
  const [History] = await Tx.insert(OrderStatusHistory).values({ OrderId, FromStatus: Changed[0].FromStatus, ToStatus: To, ActorId, Reason }).returning({ Id: OrderStatusHistory.Id })
  if (To === "Cancelled") await ReturnStock(Tx, OrderId)
  await Tx.insert(Outbox).values({ TenantId, AggregateId: OrderId, Topic: "order.status", DedupeKey: `${History.Id}:notify`, Payload: { OrderId, To } }).onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
}
```

`ChangeStatus` joins the caller's transaction, so a payment, shipment or refund write and its status change commit or roll back together. Other stacks: the same guard works in any ORM as a conditional update; an ORM `save()` after a read is the mistake to avoid.

## Verify

- [ ] `[M]` Every pair outside the map returns 409 (table-driven test over all status pairs).
- [ ] `[M]` Two parallel cancels: one success, status `Cancelled`, stock returned once.
- [ ] `[S]` Each transition adds exactly one history row; a failed transition adds none.
- [ ] `[S]` Replaying the same webhook twice leaves one outbox row and one `ShippedAt`.
- [ ] `[A]` Killing the process between commit and email leaves the outbox row that a job then sends.

## Pitfalls

- **Status updated in a controller with `order.Status = x; save()`** → lost updates and illegal jumps → the guarded function only.
- **Side effect before commit** → email sent, transaction rolled back → outbox.
- **Treating a stale webhook as an error** → provider retries forever → ignore, log, return 200.
- **`updated_at` used as history** → no actor, no reason → history table.

## Related

`backend/data/concurrency.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md` · `backend/data/audit-log.md` · `domains/commerce/cart-checkout.md`
