# Delivery tracking and status

- **Situation:** delivery status history, driver app sends status updates (picked up, arrived, delivered, failed), events arrive late or out of order, offline driver app syncing later, "the order went back to in transit", final states, customer tracking page.
- **Skip when:** statuses come only from a third-party courier's webhooks: `domains/commerce/shipping.md` already covers ranking and deduplicating those.
- **Decision:** every status change is an append-only `DeliveryEvents` row with a client event id and the time it happened on the device; the current status is derived by a guarded update that only moves forward by rank and never leaves a final state, so late, duplicated or offline-synced events cannot rewind a delivery.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Driver taps statuses online; history list per delivery |
| Standard | Offline driver app, out-of-order sync, customer tracking link, ETA |
| Advanced | Live location stream, geofenced arrival, SLA timers and breach alerts |

## Rules

### Minimum — always, never cut

- Status values and allowed transitions live in one table in code: `Unassigned → Assigned → PickedUp → OutForDelivery → Arrived → Delivered | Failed`, `Failed → OutForDelivery` (re-attempt) or `ReturnedToHub`, `Cancelled` from any state before `PickedUp`. `Unassigned` is the one pre-assignment status (the guard of `domains/logistics/delivery-assignment.md`). `ReturnedToHub` is also the end state of an undelivered food order, closed by the rider's disposition tap with `FoodDisposition` (`domains/logistics/food-delivery-dispatch.md`).
- Final states (`Delivered`, `ReturnedToHub`, `Cancelled`) are terminal: no event moves a delivery out of them; correcting one is an admin action with a reason, recorded as its own event.
- Each change inserts a `DeliveryEvents(DeliveryId, Status, OccurredAt, ReceivedAt, ActorId, ClientEventId, Lat, Lng)` row and updates `Deliveries.Status` in the same transaction; history rows are never updated or deleted.
- Only the assigned driver (or an admin) can post events for a delivery; tenant and `DriverId` are taken from the session, never the body.

### Standard — adds

- `ClientEventId` (a UUID generated once per tap on the device) is unique per delivery: a retried or re-synced event hits the constraint and returns 200 with the current state.
- `Deliveries.StatusAt` holds the `OccurredAt` of the event that set the current status; a `Failed → OutForDelivery` re-attempt applies only when the new event occurred after it.
- Apply by rank, not arrival: `UPDATE … SET "Status" = $s, "StatusRank" = $r WHERE "StatusRank" < $r AND "Status" NOT IN (finals)`. A lower-rank event is stored in history and ignored for status.
- `OccurredAt` comes from the device but is clamped: more than 5 minutes in the future → set to `ReceivedAt`; older than the delivery's creation → rejected as `400`. Both times are stored.
- History and the tracking page sort by `OccurredAt`, then `ReceivedAt`; the UI shows Cairo local time (`backend/data/time-zones.md`).
- The customer tracking link uses an unguessable token per delivery (≥ 128 bits from `crypto.randomBytes`, stored as its SHA-256 hash, looked up by hash, the public endpoint rate limited per IP), expires N days after a final state, and never shows the driver's phone or exact location after delivery.
- Side effects of a status (notify customer, settle COD, release stock) go through an outbox row written in the same transaction, keyed by the event that changed the status (`DeliveryId:Status:EventId`), so a replay never notifies twice and a legitimate second attempt (`Failed → OutForDelivery`) still notifies.

### Advanced — adds

- Location pings go to the `LocationPoints` table of `mobile/background-location.md` (time-partitioned, kept 30 days), never into `DeliveryEvents`.
- `Arrived` can be set by a geofence (within 150 m of the drop point); the driver still confirms `Delivered` with proof (`domains/logistics/proof-of-delivery.md`).
- SLA: a job flags deliveries whose `PromisedBy` passed without a final state; flags are rows, cleared by the final event.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Offline app syncs `PickedUp`, `OutForDelivery`, `Delivered` in reverse order | All three stored; status ends `Delivered`; history sorted by `OccurredAt` reads in the real order |
| `OutForDelivery` arrives after `Delivered` | Stored, ignored for status; no customer notification is sent for it |
| `Failed` then a second attempt the next day | `Failed → OutForDelivery` is allowed by the table; the attempt counter increases; status rank resets only through this explicit transition |
| The first attempt's `OutForDelivery` syncs late, after `Failed` was applied | Its `OccurredAt` is earlier than the `Failed` event's, so it is history only; a re-attempt needs an `OutForDelivery` that occurred after the failure |
| Event for a delivery already `Cancelled` | `409 DELIVERY_FINAL` (default code; keep the project's) with the final state; nothing is written and the driver app drops the job |
| Device clock 2 hours ahead | `OccurredAt` clamped to `ReceivedAt`; both kept; reports use the clamped value |
| Driver posts an event for a delivery reassigned to someone else | `404` (the delivery is not theirs, `backend/auth/rbac.md`); event not applied |
| Admin corrects a wrongly `Delivered` delivery | Explicit `CorrectStatus` with a reason and role check; new event row, old one kept |
| Delivered at 00:10 Cairo time, reported in "yesterday's" deliveries | Day bucket by `OccurredAt` in `Africa/Cairo`; it belongs to the new day |
| Someone enumerates tracking tokens on the public page | Every unknown token is the same `404`; the per-IP rate limit (e.g. 30/min) stops scanning; 128-bit tokens make guessing hopeless |
| Data at 100×: 20M events, 500 events/s at peak | Index `(TenantId, DeliveryId, OccurredAt)`; unique `(TenantId, DeliveryId, ClientEventId)` stays a plain (non-partitioned) unique index, since a partitioned table would force the partition key into it and break the dedupe; the current status is a column, never recomputed from history on read; history pages 50 events at a time |
| Twice / parallel: the app retries the same `Delivered` tap three times | One event row (unique `ClientEventId`), one status change, one notification; each retry answers 200 |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Rank: Record<string, number> = { Unassigned: 1, Assigned: 2, PickedUp: 3, OutForDelivery: 4, Arrived: 5, Failed: 6, Delivered: 7, ReturnedToHub: 7, Cancelled: 7 }
const Finals = ["Delivered", "ReturnedToHub", "Cancelled"]

export async function PostDeliveryEvent(TenantId: string, DriverId: string, Input: TDeliveryEventInput, Now: Date) {
  const OccurredAt = Input.OccurredAt.getTime() > Now.getTime() + 300_000 ? Now : Input.OccurredAt
  if (!(Input.Status in Rank)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Status", Code: "invalid_value" }])
  return db.transaction(async (Tx) => {
    const [Delivery] = await Tx.select().from(Deliveries)
      .where(and(eq(Deliveries.Id, Input.DeliveryId), eq(Deliveries.TenantId, TenantId), eq(Deliveries.DriverId, DriverId))).for("update")
    if (!Delivery) throw new AppError("DELIVERY_NOT_FOUND", 404)
    if (OccurredAt < Delivery.CreatedAt) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "OccurredAt", Code: "too_small" }])
    const [Event] = await Tx.insert(DeliveryEvents)
      .values({ TenantId, DeliveryId: Delivery.Id, Status: Input.Status, OccurredAt, ReceivedAt: Now, ActorId: DriverId, ClientEventId: Input.ClientEventId })
      .onConflictDoNothing().returning()
    if (!Event) return Delivery
    if (Finals.includes(Delivery.Status)) throw new AppError("DELIVERY_FINAL", 409)
    const IsRetry = Delivery.Status === "Failed" && Input.Status === "OutForDelivery" && OccurredAt > Delivery.StatusAt
    if (!IsRetry && Rank[Input.Status] <= Delivery.StatusRank) return Delivery
    const [Updated] = await Tx.update(Deliveries).set({ Status: Input.Status, StatusRank: Rank[Input.Status], StatusAt: OccurredAt })
      .where(and(eq(Deliveries.Id, Delivery.Id), eq(Deliveries.TenantId, TenantId))).returning()
    await Tx.insert(Outbox).values({ TenantId, AggregateId: Delivery.Id, Topic: "DeliveryStatus", DedupeKey: `${Delivery.Id}:${Input.Status}:${Event.Id}`, Payload: { DeliveryId: Delivery.Id, Status: Input.Status } })
      .onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
    return Updated
  })
}
```

The row lock serialises events for one delivery; the unique `(TenantId, DeliveryId, ClientEventId)` makes the retry a no-op before any rule runs. The transition table check (`CanTransition`) is omitted here for brevity and sits before the update.

Other stacks: same shape; the unique client event id and the rank guard are the whole idea.

## Verify

- [ ] `[M]` No event moves a `Delivered` delivery to another status; the history keeps every row.
- [ ] `[S]` Posting the same `ClientEventId` 3 times yields one row and one notification.
- [ ] `[S]` Events posted in reverse order end at the highest-rank status.
- [ ] `[S]` An event with `OccurredAt` 2 hours in the future is stored with the server time.
- [ ] `[A]` A delivery past `PromisedBy` without a final state gets exactly one SLA flag.

## Pitfalls

- **Setting status from the last request received** → delivered parcels show "in transit" → rank guard.
- **Event id generated by the server per request** → offline retries duplicate history → client event id.
- **Location pings in the events table** → the history table bloats 100× → separate partitioned table.

## Related

`domains/commerce/shipping.md` · `domains/commerce/order-state-machine.md` · `domains/logistics/proof-of-delivery.md` · `backend/data/time-zones.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md`
