# Pickup points and parcel lockers

- **Situation:** delivery to a pickup point (shop, kiosk, branch) or a parcel locker instead of home, "اقرب نقطة استلام", choosing a locker at checkout, compartment sizes, pickup code by SMS, "the locker was full when the driver arrived", parcels not collected after days, the point agent collecting COD, wrong compartment opened.
- **Skip when:** every delivery goes to the customer's door (`domains/logistics/proof-of-delivery.md`); click-and-collect from our own store stock is an order fulfilment choice (`domains/commerce/split-shipments-fulfilment.md`), not a parcel network.
- **Decision:** a pickup point or locker is a destination with capacity: a compartment (or shelf slot) is reserved for one delivery by a guarded `UPDATE … WHERE "Status" = 'Free'` picking the smallest size that fits with `FOR UPDATE SKIP LOCKED`, the driver's drop is the `Arrived` event, and the customer collects with a one-time pickup code verified on the server, which becomes the `Delivered` proof; uncollected parcels after the hold days are retrieved as a failed attempt with `ReturnDue`. Sizes, hold days and codes are defaults when the project has none; the status machine of `domains/logistics/tracking-status.md`, hashed codes with attempt limits and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A handful of staffed pickup points; shelf storage; code checked by the agent app |
| Standard | Lockers with compartment sizes, reservation, pickup codes, hold days and retrieval |
| Advanced | Locker vendor APIs (remote open, door events), COD at staffed points, dynamic capacity at checkout, alternate point on overflow |

## Rules

### Minimum — always, never cut

- Statuses stay those of tracking-status: drop at the point or locker = `Arrived` (custody moves to the point, `domains/logistics/hubs-line-haul-manifests.md`); collection = `Delivered` with a `PickupCode` proof row; retrieval after the hold = `Failed` with reason `NotCollected` and `ReturnDue` (`domains/logistics/delivery-attempts-rescheduling.md`).
- Pickup code: 6 digits from a CSPRNG, stored hashed, sent to the order's phone only after the drop (`backend/auth/otp.md` rules without its short expiry), valid until a final state; 5 wrong tries lock it (`423 PICKUP_CODE_LOCKED`), with the wrong-try counter committed before the error as in proof-of-delivery; resend at most 3 times to the order's phone, never to a number typed at the point.
- The agent app and locker never see the code or its hash; they send what the customer typed and get yes or no.
- Every query and UPDATE carries `TenantId`; an agent sees only parcels at his own point (`backend/auth/scoped-access.md`); a parcel, point or locker id of another tenant → `404`.
- The pickup code is the only key: whoever holds it may collect (a relative, a colleague), and the collector's name is recorded; ID checks only for goods whose policy says so.

### Standard — adds

- `LockerCompartments(Id, LockerId, Size, Status, DeliveryId, ReservedUntil)` with `Size` as an ordinal (`1` S, `2` M, `3` L) and `Free → Reserved → Occupied → Free` (plus `Faulty`); one live compartment per delivery (partial unique `(TenantId, DeliveryId) WHERE "Status" IN ('Reserved', 'Occupied')`).
- The size needed comes from the parcel's measured or declared dimensions (`domains/logistics/volumetric-weight-pricing.md`); a parcel bigger than the largest compartment is never offered a locker at checkout.
- Reserve when the parcel goes out for delivery, with `ReservedUntil` = planned arrival plus a buffer; a job frees expired reservations; at arrival, an expired one is re-reserved on the spot.
- Locker full on arrival: the driver app proposes the nearest point with space; moving the destination notifies the customer; if none, `NotAttempted` and the parcel goes back to the hub, never left on top of the locker.
- Hold days (default 3, per network) start at the drop; reminders on day 1 and the last day through the outbox; the retrieval task opens the compartment with an operations code, and the parcel returns to the hub custody.
- Collection and retrieval are guarded on `Occupied`: the first wins, the other gets `409 PARCEL_ALREADY_COLLECTED` or `409 PARCEL_RETRIEVED`.
- Lockers accept prepaid parcels only (`409 COD_NOT_SUPPORTED` at checkout) unless the locker takes card payment through its vendor.

### Advanced — adds

- Locker vendor commands (open, reset) go through an adapter with an idempotency key per command; door-opened and door-closed events come by verified webhook (`security/incoming-webhook-verification.md`, `ProcessedWebhooks` unique `(Provider, ConnectionId, EventId)`), and a drop is complete only after the door-closed event.
- Staffed points may collect COD: the point is a cash holder in the cod-settlement ledger (`domains/logistics/cod-settlement.md`) with its own limit and handover, never a separate cash table.
- Checkout shows free compartments by size per locker from a counter cache, refreshed on each status change; the reservation still decides.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two parcels race for the last M compartment | `SKIP LOCKED` gives it to one; the other gets an L if free, else `409 LOCKER_FULL` and the overflow flow |
| Driver arrives, the reserved door does not open | Compartment marked `Faulty`, another of the same or bigger size reserved and opened; the faulty one is excluded until maintenance |
| Compartment occupied by an unregistered parcel | Driver reports it with a photo; compartment set `Faulty` pending a check; the parcel uses another one |
| Customer types the wrong code 5 times | Locked; the sixth try with the right code gets `423 PICKUP_CODE_LOCKED`; support unlocks after verifying the order phone, audited |
| Customer collects at 23:59 on the last hold day while the retrieval job runs | Both guarded on `Occupied`; whichever commits first wins; collection after retrieval gets `409 PARCEL_RETRIEVED` and the customer is offered home delivery |
| Agent at point A tries to hand over a parcel stored at point B | Scope filter on the point → `404`; nothing released |
| Locker id of another tenant in the checkout request | `404 LOCKER_NOT_FOUND`; no availability leaked |
| Parcel 70 cm long, largest compartment 60 cm | Locker not offered at checkout; staffed points with shelf space still are |
| Data at 100×: 2,000 lockers × 60 compartments, 300 reservations a minute at peak | Reservation subquery on index `(TenantId, LockerId, Status, Size, Id)`; one statement per reservation; availability counts cached per locker and refreshed on change |
| Twice / parallel: the driver app retries the drop event | Unique `(TenantId, DeliveryId, ClientEventId)` (tracking-status) makes it a no-op; the compartment stays `Occupied` once; one pickup code sent |
| Twice / parallel: the customer taps "send code again" five times | Rate limited to 3 resends per delivery (`429` after that); since only the hash is stored, each resend issues a new code and replaces the hash; a resend never resets the wrong-try counter |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReserveCompartment(TenantId: string, LockerId: string, DeliveryId: string, MinSize: number, Until: Date) {
  if (!Number.isInteger(MinSize) || MinSize < 1 || MinSize > 3) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Size", Code: "invalid" }])
  return db.transaction(async (Tx) => {
    const [Existing] = await Tx.select({ Id: LockerCompartments.Id }).from(LockerCompartments)
      .where(and(eq(LockerCompartments.TenantId, TenantId), eq(LockerCompartments.DeliveryId, DeliveryId), inArray(LockerCompartments.Status, ["Reserved", "Occupied"])))
    if (Existing) return Existing
    const Rows = await Tx.execute<{ Id: string; Size: number }>(sql`
      UPDATE "LockerCompartments" SET "Status" = 'Reserved', "DeliveryId" = ${DeliveryId}, "ReservedUntil" = ${Until.toISOString()}::timestamptz
      WHERE "Id" = (
        SELECT C."Id" FROM "LockerCompartments" C
        WHERE C."TenantId" = ${TenantId} AND C."LockerId" = ${LockerId} AND C."Status" = 'Free' AND C."Size" >= ${MinSize}
        ORDER BY C."Size", C."Id" LIMIT 1 FOR UPDATE SKIP LOCKED)
      AND "TenantId" = ${TenantId} AND "Status" = 'Free'
      RETURNING "Id", "Size"`)
    if (!Rows[0]) throw new AppError("LOCKER_FULL", 409)
    return Rows[0]
  })
}
```

The caller has already loaded the delivery and locker through the tenant filter (unknown → 404). Two parallel calls for one delivery both pass the `Existing` read; the second hits the partial unique index on live compartments and its `23505` (read with `PgCode` (`backend/data/advisory-locks.md`)) is mapped to a re-read of the first reservation. `Until` goes in as `toISOString()` with `::timestamptz` because the postgres driver throws on a JS `Date` in a raw `sql` template. `SKIP LOCKED` lets parallel reservations take different compartments instead of queueing on the same one; the outer `"Status" = 'Free'` re-check and the partial unique index on live compartments per delivery are the second wall against a double reservation. The statement was run through drizzle-orm 0.45 on postgres-js against PostgreSQL 16 (size 2 requested: M first, then L, then no row).

Other stacks: the same `UPDATE … WHERE "Id" = (SELECT … FOR UPDATE SKIP LOCKED)` works from any SQL client.

## Verify

- [ ] `[M]` Collecting with a wrong code 5 times locks the parcel; the right code afterwards is refused.
- [ ] `[M]` The agent app's responses never contain the pickup code or its hash.
- [ ] `[S]` 10 parallel reservations for 6 free compartments reserve 6 distinct compartments and return 4 `409 LOCKER_FULL`.
- [ ] `[S]` A parcel not collected after the hold days becomes `Failed` with `NotCollected` and `ReturnDue`, and the compartment is `Free` after retrieval.
- [ ] `[A]` A drop is complete only after the vendor's door-closed event; a replayed event changes nothing.

## Pitfalls

- **Picking a free compartment with `SELECT` then `UPDATE`** → two parcels reserved into one door → single guarded statement with `SKIP LOCKED`.
- **Pickup code generated with `Math.random` or sent before the drop** → guessable codes, customers arriving at empty lockers → CSPRNG, sent after the door closes.
- **A new `AtLocker` status** → tracking ranks and courier mappings break → `Arrived` plus custody.
- **Leaving parcels uncollected forever** → lockers fill up and the network stalls → hold days and retrieval.

## Related

`domains/logistics/tracking-status.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/hubs-line-haul-manifests.md` · `domains/logistics/delivery-attempts-rescheduling.md` · `domains/logistics/cod-settlement.md` · `backend/auth/otp.md` · `backend/data/queue-tables-skip-locked.md` · `security/incoming-webhook-verification.md`
