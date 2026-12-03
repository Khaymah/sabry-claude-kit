# Service reminders by mileage and date

- **Situation:** reminding customers that their car is due for service ("ميعاد غيار الزيت", "صيانة الـ 10,000"), intervals by kilometres or months whichever comes first, estimating when a car will reach the km, WhatsApp or SMS reminders, not reminding a customer who already came or sold the car, recall campaigns (استدعاء) for a VIN range.
- **Skip when:** reminders for a booked appointment (`domains/booking/reminders-confirmations.md`); fleet maintenance driven by telematics that already sends exact km (then use its readings as the source and keep the rest of this file).
- **Decision:** each vehicle has one due row per service type, recomputed only when a service is completed or a new trusted odometer reading arrives: `DueKm = LastDoneKm + IntervalKm`, `DueDate = LastDoneDate + IntervalMonths`, and an estimated date for the km from the car's own average daily km; the earlier of the two drives reminders, which a periodic job claims once per `(VehicleId, ServiceType, DueKey, Kind)` and sends only if the service is still due and the recipient is the car's current owner who allows that channel. Intervals, offsets, quiet hours and the default daily km are the owner's or the manufacturer's; claim-once sending, the re-check at send time and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One reminder per service by date only, one channel |
| Standard | Km and date intervals, estimated due date from readings, several reminders, opt-out per channel, sold cars excluded |
| Advanced | Service plans per model from the manufacturer, recall campaigns, conversion tracking to bookings |

## Rules

### Minimum — always, never cut

- `ServiceIntervals(TenantId, MakeId, ModelId, ServiceType, IntervalKm, IntervalMonths, ValidFrom)`; a model with no row uses the tenant default row; either interval may be null but not both.
- `VehicleServiceDue(TenantId, VehicleId, ServiceType, LastDoneDate, LastDoneKm, DueKm, DueDate, EstimatedDueDate, DueKey, Active)`, unique `(TenantId, VehicleId, ServiceType)`; recomputed in the transaction that completes the job card containing that service (`domains/automotive/workshop-job-cards.md`).
- Month arithmetic clamps to the month's last day (31 August + 6 months = 28/29 February); dates are Cairo calendar dates.
- A reminder is claimed by inserting `ServiceReminders(TenantId, VehicleId, ServiceType, DueKey, Kind)` with a unique key on all five and `ON CONFLICT DO NOTHING RETURNING`; only claimed rows are sent; sending happens after commit through the Outbox (`architecture/events-side-effects.md`).
- At send time the worker re-checks: the due row still has the same `DueKey` (not serviced since), the vehicle is active, and the recipient is the current owner (`VehicleOwnerships` row with no `ValidTo`, `domains/automotive/vehicle-history.md`) → else the reminder is marked `Skipped`.
- Channel consent follows `backend/workflows/notification-preferences.md`; WhatsApp uses approved templates (`domains/messaging/whatsapp.md`); no reminders in quiet hours (default 21:00–10:00 Cairo, shifted to the next allowed time).
- Every query and every message is tenant-scoped; one tenant's job never reads another's vehicles.

### Standard — adds

- Daily km = `(newest − oldest effective km) ÷ days` over readings in the last 365 days spanning at least 30 days, floored to an integer and clamped 0–500; readings flagged `Rollback` or `Suspect` are ignored; with too few readings the owner's default (e.g. 40 km/day) applies.
- `EstimatedDueDate = min(DueDate, LatestReadingDate + ceil((DueKm − LatestKm) ÷ DailyKm))`, recomputed when a trusted reading arrives; `DueKey` changes only when a service is done, so new readings move the date without re-sending reminders already claimed.
- Reminder kinds by offset from `EstimatedDueDate` (owner's values, e.g. 14 days before, on the day, 30 days after); at most the owner's maximum overdue reminders per due, then silence.
- A service done elsewhere and reported by the customer is a `Customer` odometer reading plus a "done elsewhere" event that resets the due row.
- The reminder carries a booking link with a signed token naming the vehicle and service, never the plate or phone in the URL.

### Advanced — adds

- Recall campaigns: `RecallCampaigns(Make, Model, VinFrom, VinTo or VinList, Mandatory)`; matching vehicles get a recall notice per campaign keyed `(CampaignId, VehicleId)`; whether a safety recall ignores marketing opt-outs is the owner's lawyer's call.
- Conversion: a booking or job card for that service within 60 days links back to the reminder for reporting.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Oil every 10,000 km or 6 months; done 10 Jan 2026 at 50,000 km; reading 10 Mar 2026 at 57,000 km | 7,000 km in 59 days → 118 km/day; 3,000 km left → 26 days → estimated 5 Apr 2026, earlier than the 10 Jul date limit |
| No reading since the last service | Date limit only, or the default daily km if the owner set one |
| Reading flagged `Rollback` (85,000 after 120,000) | Ignored for the estimate; due row unchanged |
| Customer sold the car last week | Old owner gets nothing; the new owner only if registered and opted in |
| Car serviced yesterday, the reminder job claimed today's reminder before the job card closed | The send-time re-check sees a new `DueKey`; reminder `Skipped` |
| Reminder becomes due at 02:00 Cairo | Sent at 10:00 Cairo; the DST change is handled by the zone, not a fixed offset |
| Customer replied STOP on WhatsApp | Channel opted out; later reminders on that channel are `Skipped`; SMS only if separately allowed |
| Service plan row for a model changed from 10,000 to 15,000 km | Applies from the next completed service; current due rows keep their `DueKm` |
| Another tenant's vehicle id in a booking link | Token check fails: `404`; no data shown |
| Data at 100×: 1M vehicles, 4 service types each | Partial index `(TenantId, EstimatedDueDate) WHERE "Active"`; the job claims at most 1,000 rows per statement for a 7-day window and repeats until nothing is left |
| Twice / parallel: the reminder job runs twice or on two servers | Unique `(TenantId, VehicleId, ServiceType, DueKey, Kind)`: each reminder claimed and sent once |
| The job did not run for two days, or a new reading moved the estimate 3 days earlier | Claimed on the next run (look-back of 7 days), still once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function EstimateDue(D: { DueKm: number; DueDate: string; LatestKm: number | null; LatestDate: string | null; DailyKm: number }) {
  if (D.LatestKm === null || D.LatestDate === null || D.DailyKm <= 0) return D.DueDate
  const DaysLeft = D.DueKm <= D.LatestKm ? 0 : Math.ceil((D.DueKm - D.LatestKm) / D.DailyKm)
  const ByKm = new Date(Date.parse(`${D.LatestDate}T00:00:00Z`) + DaysLeft * 86_400_000).toISOString().slice(0, 10)
  return ByKm < D.DueDate ? ByKm : D.DueDate
}

export function DailyKm(Readings: { Km: number; Date: string }[], DefaultKm: number) {
  if (Readings.length < 2) return DefaultKm
  const Sorted = [...Readings].sort((A, B) => A.Date.localeCompare(B.Date))
  const First = Sorted[0]
  const Last = Sorted[Sorted.length - 1]
  const Days = (Date.parse(Last.Date) - Date.parse(First.Date)) / 86_400_000
  if (Days < 30) return DefaultKm
  return Math.min(500, Math.max(0, Math.floor((Last.Km - First.Km) / Days)))
}

export async function ClaimDueReminders(Tx: TTx, TenantId: string, Day: string, Kind: string, OffsetDays: number) {
  return Tx.execute<{ VehicleId: string; ServiceType: string; DueKey: string }>(sql`
    INSERT INTO "ServiceReminders" ("TenantId", "VehicleId", "ServiceType", "DueKey", "Kind", "Status")
    SELECT D."TenantId", D."VehicleId", D."ServiceType", D."DueKey", ${Kind}, 'Claimed'
    FROM "VehicleServiceDue" D
    WHERE D."TenantId" = ${TenantId} AND D."Active"
      AND D."EstimatedDueDate" BETWEEN (${Day}::date + ${OffsetDays}::int - 7) AND (${Day}::date + ${OffsetDays}::int)
      AND NOT EXISTS (SELECT 1 FROM "ServiceReminders" R WHERE R."TenantId" = D."TenantId" AND R."VehicleId" = D."VehicleId"
        AND R."ServiceType" = D."ServiceType" AND R."DueKey" = D."DueKey" AND R."Kind" = ${Kind})
    LIMIT 1000
    ON CONFLICT ("TenantId", "VehicleId", "ServiceType", "DueKey", "Kind") DO NOTHING
    RETURNING "VehicleId", "ServiceType", "DueKey"`)
}
```

`ClaimDueReminders` runs in the job's transaction together with the Outbox rows for the claimed reminders, one tenant and kind at a time; the job calls it again in a new transaction until it returns no rows. The 7-day look-back catches a missed run or an estimate that moved earlier, and the claim row stops anything being sent twice. `Day` is today's Cairo date computed once by the job, validated as `YYYY-MM-DD`; `OffsetDays` comes from the owner's settings (−60…60).

Other stacks: the same claim-once row; a cron library that "remembers" what it sent is not a guard.

## Verify

- [ ] `[M]` The worked example gives 5 April 2026.
- [ ] `[M]` Running the reminder job twice for a day sends each reminder once.
- [ ] `[S]` A service completed after claiming but before sending results in `Skipped`.
- [ ] `[S]` A sold car's previous owner receives nothing.
- [ ] `[A]` A recall campaign notifies each matching vehicle once, even when its owner changed mid-campaign.

## Pitfalls

- **Reminder dates fixed at service time from a guessed 1,000 km/month** → low-mileage drivers nagged, high-mileage ones late → estimate from the car's own readings.
- **Scheduling a delayed job per reminder at service time** → the job fires after a sale or a new service → claim at the time and re-check at send.
- **Sending to the phone on the old job card** → messages to the previous owner → current ownership row.
- **Using rollback readings** → negative or absurd estimates → ignore flagged readings.

## Related

`domains/automotive/vehicle-history.md` · `domains/automotive/workshop-job-cards.md` · `domains/booking/reminders-confirmations.md` · `backend/workflows/notification-preferences.md` · `domains/messaging/whatsapp.md` · `backend/workflows/scheduled-jobs.md`
