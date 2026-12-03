# Delivery attempts and rescheduling

- **Situation:** failed delivery attempts, "the customer didn't answer", "deliver tomorrow instead", the customer picks a new day from the tracking link, call-centre follow-up on failed parcels (NDR), how many attempts before return to the merchant (RTO), "the driver marked it failed without going", re-attempt by another driver, "الشحنة اترجعت ليه", "العميل عايز يأجل".
- **Skip when:** a third-party courier makes the attempts and only reports them (`domains/commerce/shipping.md`, `integrations/bosta-shipping.md`); the proof captured at the door is `domains/logistics/proof-of-delivery.md`, the parcel's way back after the last attempt is `domains/logistics/reverse-logistics.md`.
- **Decision:** every failed attempt is a `DeliveryAttempts` row written in the same transaction as the `Failed` event, and the server, not the driver, decides from the reason whether it counts toward `MaxAttempts` and which Cairo working day the next attempt may go out (`NextAttemptOn`); a re-attempt is the existing `Failed → OutForDelivery` transition, allowed only on or after that day, and the last counting failure sends the parcel to `ReturnedToHub` at its hub scan. Limits, reason lists and codes are defaults when the project has none; the status machine of `domains/logistics/tracking-status.md`, the tenant filter and guarded updates stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Driver records a failed attempt with a reason; dispatcher re-sends it the next day by hand |
| Standard | Attempt limits, customer reschedule from the tracking link, NDR follow-up, re-attempt by another driver |
| Advanced | Attempt verification (GPS, call log), customer disputes of fake attempts, re-attempt and return fees per merchant contract |

## Rules

### Minimum — always, never cut

- Reasons come from the fixed list of `domains/logistics/proof-of-delivery.md` (`CustomerNotAnswering`, `WrongAddress`, `Refused`, `Closed`, `NoCash`, `Other` with text ≤ 300 chars) plus two this file adds: `CustomerRescheduled` (the customer asked for another day) and `NotAttempted` (our side: ran out of shift, vehicle broke down). `NotCollected` (`domains/logistics/pickup-points-lockers.md`) and `QualityRejected` (`domains/logistics/cold-chain.md`) are written by those flows and go straight to `ReturnDue`. Keep the project's list if it has one.
- The server sets `Counts` on the attempt: `NotAttempted` never counts; `CustomerRescheduled` counts only after `MaxReschedules` (default 2) is used up; every other reason counts. The driver app never sends `Counts`.
- `Deliveries.AttemptSeq` numbers all attempts (unique `(TenantId, DeliveryId, AttemptNo)` from proof-of-delivery); `Deliveries.AttemptCount` counts only counting ones and rises by a conditional update `WHERE "AttemptCount" < $Max`. No row → `409 MAX_ATTEMPTS_REACHED`.
- Status moves only through tracking-status's table: `OutForDelivery | Arrived → Failed`, `Failed → OutForDelivery` (re-attempt), `Failed → ReturnedToHub`. Nothing here adds a status; "rescheduled", "awaiting address" and "return due" are columns, not statuses.
- A failed attempt writes no cash entry; the COD amount stays due (`domains/logistics/cod-settlement.md`).
- Every query and UPDATE carries `TenantId`; driver calls add `DriverId = caller`; another driver's or tenant's delivery → `404 DELIVERY_NOT_FOUND`.

### Standard — adds

- `NextAttemptOn date` (Cairo) is set by the server at the failure: the day the customer asked for (validated below), else the next working day from `backend/data/working-days-holidays-calendar.md` (`AddWorkingDays(Cal, Today, 1)`); `WrongAddress` and `NoCash` leave it null with `AwaitingCustomer = true` until the customer fixes the address or confirms.
- A failed parcel never sleeps with the driver: it is scanned into the hub the same day (`domains/logistics/hubs-line-haul-manifests.md`); that scan ends the assignment (`EndReason = 'ReturnedForRetry'`), releases his capacity and expected cash, and clears `Deliveries.DriverId`.
- Re-assigning a failed delivery uses the guarded update of `domains/logistics/delivery-assignment.md` with `"Status" = 'Failed' AND "DriverId" IS NULL AND "NextAttemptOn" <= $Today` in place of `'Unassigned'`; the status stays `Failed` until the new driver posts `OutForDelivery`.
- Customer reschedule (tracking link token, call centre): a working day from tomorrow to `Today + HoldDays` (default 5); allowed while `Unassigned`, `Assigned`, `PickedUp` or `Failed` and not awaiting return; while `OutForDelivery` or `Arrived` it is `409 DELIVERY_IN_PROGRESS` and the driver is told by push instead.
- After each failure an NDR message (SMS or WhatsApp, `domains/messaging/whatsapp.md`) goes through the outbox with `DedupeKey = Attempt:<DeliveryId>:<AttemptNo>`, carrying the reschedule link; it shows the reason in customer words, never the driver's note.
- When the counting failure reaches `MaxAttempts` (default 3, per tenant or merchant contract) `NextAttemptOn` stays null and `ReturnDue = true`; the hub scan then sets `ReturnedToHub` and the reverse flow starts.
- `Refused` with a refusal the customer confirms on the NDR call goes straight to `ReturnDue`; refusals of COD parcels are a top fraud and cost signal reported per customer phone (`NormalizePhone`).

### Advanced — adds

- Each attempt stores the device fix and `DistanceFromDropM`; `CustomerNotAnswering` needs at least 2 calls through the app's masked calling within 10 minutes before the tap. Over 500 m from the drop point or no call log flags the attempt `Unverified` for a supervisor; it does not block the driver offline.
- The customer may dispute ("nobody came") from the NDR link within 24 h; an upheld dispute sets `Counts = false` and `AttributedTo = 'Driver'` (for `domains/logistics/courier-performance-kpis.md`) and lowers `AttemptCount` and clears `ReturnDue` by a guarded update while the delivery is still `Failed`; once `ReturnedToHub` only the audited correction of tracking-status can change it.
- Re-attempt and return fees are price lines from the delivery's `RateVersionId` (`domains/logistics/zones-pricing.md`), one per counting attempt (unique `(TenantId, DeliveryId, Kind, AttemptNo)`), billed to the merchant, never to the customer at the door.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Third counting failure with `MaxAttempts = 3` | Attempt stored, `AttemptCount = 3`, `ReturnDue = true`, `NextAttemptOn` null; a later `OutForDelivery` → `409 MAX_ATTEMPTS_REACHED`; hub scan sets `ReturnedToHub` |
| Driver taps `NotAttempted` on 12 parcels at 21:00 | 12 attempts with `Counts = false`; each gets `NextAttemptOn` = next working day; the driver's report shows 12 misses, the customers' counts are untouched |
| Customer asks for Friday when the tenant calendar has Friday off | `400 VALIDATION_FAILED` with `Details` `[{ Field: "Day", Code: "not_working_day" }]` and the next working days offered |
| Customer picks a day 10 days ahead with `HoldDays = 5` | `400 VALIDATION_FAILED` (`out_of_range`, `Params: { MaxDays: 5 }`) |
| Customer reschedules while the driver is already out with the parcel | `409 DELIVERY_IN_PROGRESS`; the driver gets a push with the request; he records `CustomerRescheduled` at the door or on the call |
| Failure tapped at 23:40 Cairo, synced offline at 00:20 | `NextAttemptOn` computed from the Cairo date of `OccurredAt` (yesterday) plus one working day, not from the sync time |
| Attempt 900 m from the pin with no call logged | Stored and counted, flagged `Unverified`; a supervisor review can set `Counts = false` |
| Reschedule link token of another delivery, or an id of another tenant in the call-centre screen | Unknown token → the same `404` as any bad token, rate limited per IP; tenant-filtered lookup → `404 DELIVERY_NOT_FOUND` |
| `WrongAddress`; the customer fixes the pin into another zone | Re-quoted (`domains/logistics/zones-pricing.md`); a higher fee needs the merchant's acceptance before `AwaitingCustomer` clears |
| Data at 100×: 30k failures a day, re-attempt board for 40 hubs at 07:00 | Board reads `WHERE "Status" = 'Failed' AND "NextAttemptOn" <= $Today` on partial index `(TenantId, HubId, NextAttemptOn) WHERE "Status" = 'Failed'`, keyset pages of 100; NDR messages enqueued with `EnqueueMany` per transaction batch |
| Twice / parallel: the app retries the same `Failed` tap | Unique `(TenantId, DeliveryId, ClientEventId)` makes the retry a no-op before the attempt code runs; one attempt row, one NDR message |
| Twice / parallel: customer reschedules from the link while the call centre sets another day | Both are guarded updates on the delivery row; the last committed day wins, `RescheduleCount` rises twice and both are in the history |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TFail = { Reason: string; ReasonText?: string; RequestedDay?: string; DistanceFromDropM?: number }
type TAttemptRules = { MaxAttempts: number; MaxReschedules: number; HoldDays: number }

export async function RecordFailedAttempt(Tx: TTx, TenantId: string, DriverId: string, DeliveryId: string, Input: TFail, OccurredAt: Date, Cal: TDayCalendar, R: TAttemptRules) {
  const [D] = await Tx.select({ RescheduleCount: Deliveries.RescheduleCount, AttemptCount: Deliveries.AttemptCount }).from(Deliveries)
    .where(and(eq(Deliveries.Id, DeliveryId), eq(Deliveries.TenantId, TenantId), eq(Deliveries.DriverId, DriverId), inArray(Deliveries.Status, ["OutForDelivery", "Arrived"]))).for("update")
  if (!D) throw new AppError("DELIVERY_NOT_FOUND", 404)
  const IsReschedule = Input.Reason === "CustomerRescheduled"
  const Counts = Input.Reason !== "NotAttempted" && !(IsReschedule && D.RescheduleCount < R.MaxReschedules)
  if (Counts && D.AttemptCount >= R.MaxAttempts) throw new AppError("MAX_ATTEMPTS_REACHED", 409)
  const Last = Counts && D.AttemptCount + 1 >= R.MaxAttempts
  const Day = new Intl.DateTimeFormat("en-CA", { timeZone: Cal.Zone }).format(OccurredAt)
  const Waits = ["WrongAddress", "NoCash"].includes(Input.Reason) || (Input.Reason === "Refused" && Last)
  const Next = Last || Waits ? null : IsReschedule && Input.RequestedDay ? ValidDay(Cal, Day, Input.RequestedDay, R.HoldDays) : AddWorkingDays(Cal, Day, 1).DueOn
  const [U] = await Tx.update(Deliveries).set({
    Status: "Failed", StatusRank: 6, StatusAt: OccurredAt, AttemptSeq: sql`${Deliveries.AttemptSeq} + 1`,
    AttemptCount: Counts ? sql`${Deliveries.AttemptCount} + 1` : Deliveries.AttemptCount,
    RescheduleCount: IsReschedule ? sql`${Deliveries.RescheduleCount} + 1` : Deliveries.RescheduleCount,
    NextAttemptOn: Next, AwaitingCustomer: Waits, ReturnDue: Last,
  }).where(and(eq(Deliveries.Id, DeliveryId), eq(Deliveries.TenantId, TenantId))).returning({ AttemptNo: Deliveries.AttemptSeq })
  await Tx.insert(DeliveryAttempts).values({ TenantId, DeliveryId, AttemptNo: U.AttemptNo, Outcome: "Failed", Reason: Input.Reason, ReasonText: Input.ReasonText, DriverId, Counts, DistanceFromDropM: Input.DistanceFromDropM, OccurredAt })
  await EnqueueMany(Tx, TenantId, [{ Name: "SendNdr", Data: { DeliveryId, AttemptNo: U.AttemptNo }, DedupeKey: `Attempt:${DeliveryId}:${U.AttemptNo}` }])
  return { AttemptNo: U.AttemptNo, NextAttemptOn: Next, ReturnDue: Last }
}

function ValidDay(Cal: TDayCalendar, Today: string, Day: string, HoldDays: number) {
  const Max = new Date(Date.parse(Today) + HoldDays * 86_400_000).toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(Day) || Day <= Today || Day > Max) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Day", Code: "out_of_range", Params: { MaxDays: HoldDays } }])
  if (!IsWorkingDay(Cal, Day)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Day", Code: "not_working_day" }])
  return Day
}
```

It is the `Failed` branch of `PostDeliveryEvent` in `domains/logistics/tracking-status.md`: it runs after the `ClientEventId` insert proved the tap is new (so a retry never reaches it) and replaces that function's generic status update; the row lock serialises it with a parallel reschedule. `Day` is the Cairo date of the tap's `OccurredAt` (`LocalToday` would give the sync day); `AddWorkingDays` returns `{ DueOn, Provisional }`. Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables.

Other stacks: the same locked read, server-decided `Counts` and one conditional update work in any ORM.

## Verify

- [ ] `[M]` A `NotAttempted` failure leaves `AttemptCount` unchanged; a `CustomerNotAnswering` failure raises it by one.
- [ ] `[M]` After `MaxAttempts` counting failures, `OutForDelivery` returns `409 MAX_ATTEMPTS_REACHED`.
- [ ] `[S]` A failure on Thursday with Friday off gives `NextAttemptOn` = Saturday; a re-assign before that day matches no row.
- [ ] `[S]` Rescheduling while `OutForDelivery` returns 409; to a non-working day returns 400 with `not_working_day`.
- [ ] `[A]` An upheld dispute lowers `AttemptCount` only while the delivery is still `Failed`.

## Pitfalls

- **Counting every `Failed` toward the limit** → our own misses return parcels the customer wanted → server-decided `Counts`.
- **A new status like `Rescheduled`** → rank guard, reports and courier mapping break → a date column on `Failed`.
- **Next attempt computed as `now + 24h` in UTC** → parcels go out on Fridays or a day late → Cairo working-day calendar.
- **Re-attempt by overwriting `DriverId`** → the old driver still counts the parcel and its cash → end the assignment at the hub scan.

## Related

`domains/logistics/tracking-status.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/delivery-assignment.md` · `domains/logistics/reverse-logistics.md` · `domains/logistics/hubs-line-haul-manifests.md` · `backend/data/working-days-holidays-calendar.md` · `domains/messaging/whatsapp.md`
