# Cold chain in transit

- **Situation:** delivering medicines, vaccines, insulin, frozen or chilled food and groceries that must stay in a temperature range (2–8 °C, ≤ −18 °C, 15–25 °C), data loggers in boxes or vehicle sensors, insulated boxes with gel packs and a validated hold time, "the reefer broke down on the desert road", temperature excursions, quarantine and release by the pharmacist, Egyptian summer at 40 °C+, "سلسلة التبريد".
- **Skip when:** the goods are ambient; temperature checks at the warehouse door on receiving are `domains/inventory/receiving-quality-inspection.md`; batch expiry is `domains/inventory/batches-expiry.md`.
- **Decision:** a cold shipment carries a required temperature class (the strictest of its items) and a `MustDeliverBy` from its packaging's validated hold time; readings from loggers or vehicle sensors are stored append-only in integer tenths of a degree, and an excursion (time outside the range beyond the product's allowance, or a data gap longer than the logging interval allows) is computed on the server and puts the delivery on `QualityHold`, which blocks `Delivered` until a qualified person releases or rejects it. Ranges, allowances, hold times and retention are dated rows confirmed by the client's pharmacist or quality lead (and the Egyptian Drug Authority's current rules for medicines); integer readings, server-computed excursions and the hold that blocks delivery stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Chilled or frozen food with insulated boxes; driver records the temperature at pickup and at handover |
| Standard | Loggers per box or vehicle, automatic excursion detection, quality hold and release, eligible vehicles only |
| Advanced | Medicines under GDP-style rules: calibrated loggers, summer and winter packaging profiles, long record retention, live alerts from the vehicle |

## Rules

### Minimum — always, never cut

- Temperature classes are rows (`Frozen` max −18.0 °C, `Chilled` 2.0–8.0 °C, `ControlledRoom` 15.0–25.0 °C, plus the client's own), stored as integer tenths (`MinDeciC`, `MaxDeciC`: −180, 20, 80); readings are integer tenths too, never floats.
- The class comes from the product master; a shipment takes the strictest class of its items, and items of different classes never share a box or bag: adding one to a bag of another class → `409 TEMPERATURE_CLASS_MISMATCH` (`domains/logistics/hubs-line-haul-manifests.md`).
- `MustDeliverBy = PackedAt + HoldMinutes` of the packaging type used (validated hold time, a summer profile May–September by default); a job warns the dispatcher at 80% of it; a parcel past it is not attempted and goes to quality review.
- Cold jobs go only to drivers whose vehicle or cooler box is certified for the class (`domains/logistics/fleet-drivers.md`, vehicle documents); otherwise the assignment answers `409 DRIVER_NOT_AVAILABLE`.
- Handover records the reading at the door as a proof row (`Kind = 'Temperature'`, `domains/logistics/proof-of-delivery.md`); the receiver (a pharmacy) may refuse an out-of-range parcel: `Failed` with `Refused`.
- Every query and UPDATE carries `TenantId`; a logger, shipment or reading of another tenant → `404`.

### Standard — adds

- `Loggers(Id, Serial, CalibratedUntil, IntervalSeconds)` and `LoggerAssignments(LoggerId, DeliveryId, From, To)`; readings `TemperatureReadings(LoggerId, RecordedAt, DeciC)` with unique `(TenantId, LoggerId, RecordedAt)`, uploaded in batches (≤ 2,000 readings per call), each value within −500..+700 tenths (else stored as `SensorFault`, never as a temperature).
- Excursion: consecutive readings outside the class range for longer than the product's allowance (default 0 minutes for vaccines, as configured) make the delivery `QualityHold = true`; a gap with no readings longer than 2 × the logger interval counts as unknown, and unknown is treated as an excursion, never as in range.
- `QualityHold` blocks `Delivered`: the proof transaction checks it and answers `409 COLD_CHAIN_HOLD`; the driver app shows "call quality" instead of the OTP step.
- Release or reject is a guarded action by a user with `Quality.Release` (the pharmacist or QA), with a reason and the readings reviewed (`backend/data/audit-log.md`); reject sends the parcel back as `Failed` with reason `QualityRejected` and `ReturnDue`, and the reverse flow writes it off (`domains/logistics/reverse-logistics.md`).
- A logger past `CalibratedUntil` is not assigned to new shipments; readings from it are stored but flagged.
- Readings arriving after `Delivered` (late sync) that show an excursion open a `PostDeliveryExcursion` quality case and notify the receiver to quarantine the goods; the delivery status does not change.

### Advanced — adds

- Vehicle sensors stream readings every minute; an excursion in progress alerts the driver and dispatcher in real time (`backend/api/realtime-sse.md`) so the box can be re-iced before the allowance runs out.
- Record retention for medicines is a dated policy row (for years after product expiry: confirm with the client's pharmacist and the current EDA rules) and is excluded from the short location-retention purge; readings are not personal data but the route is (`mobile/background-location.md`).
- Packaging qualification records (which box and gel-pack configuration holds which class for how long under which ambient profile) are versioned; a shipment stores the version used.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Chilled insulin reads 9.0 °C for 10 minutes with a 30-minute allowance | Recorded, no hold; the excursion minutes are kept on the shipment for the receiver's report |
| Same parcel reads 9.0 °C for 40 minutes | `QualityHold`; `Delivered` returns `409 COLD_CHAIN_HOLD` until the pharmacist releases or rejects |
| Logger with a 5-minute interval silent for 25 minutes | Gap > 2 × interval → treated as an excursion; hold |
| Excursion found in readings synced an hour after delivery | `PostDeliveryExcursion` case; the receiver is told to quarantine; the delivery stays `Delivered` |
| Reading of `−999` or `"8.5"` as a float string | `−999` stored as `SensorFault`; `"8.5"` converted once at the edge to 85 tenths; nothing compares floats |
| Frozen fish added to a bag of chilled vaccines | `409 TEMPERATURE_CLASS_MISMATCH`; not added |
| Box packed at 06:00 with a 10-hour summer hold time, route delayed | Warning at 14:00; at 16:00 the parcel is not attempted, returns for quality review |
| Driver's cooler-box certificate expired yesterday | Not eligible for cold jobs: `409 DRIVER_NOT_AVAILABLE` on assignment |
| Logger id of another tenant in an upload | `404`; no readings stored; the device credential is checked against the tenant |
| Data at 100×: 5,000 loggers at one reading a minute (7.2M rows a day) | Readings partitioned by month on `RecordedAt` (dedupe key includes it), batch inserts of 2,000, excursion evaluated incrementally per logger from the last processed reading, never by rescanning a shipment's history |
| Twice / parallel: the logger gateway re-uploads the same batch | Unique `(TenantId, LoggerId, RecordedAt)` → `onConflictDoNothing`; excursion state unchanged |
| Twice / parallel: two QA users release and reject the same hold at once | Guarded update `WHERE "QualityHold" = true`; the first decision wins, the second gets `409 HOLD_ALREADY_DECIDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TReading = { RecordedAt: Date; DeciC: number }
type TRange = { MinDeciC: number; MaxDeciC: number; AllowanceMin: number; IntervalSec: number }

export function EvaluateExcursion(Readings: TReading[], R: TRange, From: Date, Until: Date) {
  let RunStart: Date | null = null
  let LongestRunMin = 0
  let LongestGapMin = 0
  for (let I = 0; I < Readings.length; I++) {
    const P = Readings[I]
    if (!Number.isInteger(P.DeciC)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: `Readings.${I}.DeciC`, Code: "invalid" }])
    if (I > 0) LongestGapMin = Math.max(LongestGapMin, (P.RecordedAt.getTime() - Readings[I - 1].RecordedAt.getTime()) / 60_000)
    const Outside = P.DeciC < R.MinDeciC || P.DeciC > R.MaxDeciC
    if (Outside && !RunStart) RunStart = P.RecordedAt
    if (!Outside) RunStart = null
    if (RunStart) LongestRunMin = Math.max(LongestRunMin, (P.RecordedAt.getTime() - RunStart.getTime()) / 60_000 + R.IntervalSec / 60)
  }
  const Edges = Readings.length ? [Readings[0].RecordedAt.getTime() - From.getTime(), Until.getTime() - Readings[Readings.length - 1].RecordedAt.getTime()] : [Until.getTime() - From.getTime()]
  LongestGapMin = Math.max(LongestGapMin, ...Edges.map((Ms) => Ms / 60_000))
  const GapTooLong = LongestGapMin > (2 * R.IntervalSec) / 60
  return { Hold: LongestRunMin > R.AllowanceMin || GapTooLong, LongestRunMin, LongestGapMin, GapTooLong }
}
```

Readings are the logger's assignment window `[From, Until)` (until now while in transit), sorted by `RecordedAt` and de-duplicated by the unique key; the gaps at both ends count, so a logger that never reported puts the parcel on hold; a run counts the reading interval of its last point, so one reading outside a 5-minute logger is 5 minutes, not 0. The caller sets `QualityHold` with a guarded update in the same transaction as the readings insert. Typechecked with TypeScript 5.9; the 10-minute, 40-minute and 25-minute-gap rows were run through it.

Other stacks: the same integer comparison and gap rule; never average temperatures to hide a spike.

## Verify

- [ ] `[M]` A delivery on `QualityHold` cannot be marked `Delivered` (409).
- [ ] `[M]` No reading is stored as a float; `"8.5"` is stored as 85.
- [ ] `[S]` A 25-minute gap on a 5-minute logger puts the delivery on hold.
- [ ] `[S]` Re-uploading a batch of readings adds no rows and changes no hold.
- [ ] `[A]` A late-synced excursion after delivery opens exactly one `PostDeliveryExcursion` case.

## Pitfalls

- **No readings treated as "fine"** → a dead logger hides a broken cold chain → gaps are excursions.
- **Averaging readings per hour** → a 40-minute spike disappears → evaluate runs on raw readings.
- **Driver releases his own hold** → spoiled vaccines delivered → only `Quality.Release` users, audited.
- **Winter hold times used in August** → boxes warm up before delivery → seasonal packaging profiles.

## Related

`domains/inventory/receiving-quality-inspection.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/fleet-drivers.md` · `domains/logistics/hubs-line-haul-manifests.md` · `domains/logistics/reverse-logistics.md` · `domains/inventory/batches-expiry.md` · `backend/data/partitioning-time-series.md` · `domains/pharmacy/dispensing.md`
