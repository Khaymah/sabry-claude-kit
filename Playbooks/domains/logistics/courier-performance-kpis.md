# Courier performance KPIs

- **Situation:** delivery success rate, first-attempt delivery rate (FADR), on-time rate against the promised window, return-to-origin (RTO) rate, attempts per parcel, hub dwell time, COD remittance days, driver scorecards and rankings for bonuses, "the ops sheet says 92% and the dashboard says 85%", "المندوب ده نسبة التسليم بتاعته كام".
- **Skip when:** an ops metrics dashboard (latency, errors) is wanted: `quality/observability/metrics.md`. The generic KPI catalogue, targets and RAG status are `backend/reporting/kpi-catalog.md`; daily summaries and dirty days are `backend/reporting/dashboards-kpis.md`. This file defines the logistics KPIs and their attribution.
- **Decision:** each logistics KPI has one catalogued definition with an exact numerator, denominator and cohort date in Cairo (attempt day, promise day or final-state day, never "the day the report runs"), computed from `DeliveryAttempts`, `DeliveryEvents` and custody scans into daily summary rows recomputed per dirty day; driver scores count only failures attributable to the driver, need a minimum volume, and compare drivers only within the same zone and vehicle type. Thresholds and peer groups are defaults when the project has none; one definition per KPI, the tenant and scope filters and recomputation from source rows stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Success rate and attempts per day for the owner; computed from final states |
| Standard | FADR, on-time and RTO rates per hub, zone, merchant and driver; dirty-day recompute; driver scorecards |
| Advanced | Hub dwell and line-haul on-time from scans, COD remittance days, peer-group rankings for incentives, anomaly alerts |

## Rules

### Minimum — always, never cut

- Definitions (default; register them in `backend/reporting/kpi-catalog.md` with versions):
  - `SuccessRate = Delivered / (Delivered + ReturnedToHub)`, cohort = Cairo day of the final state; `Cancelled` is excluded from both sides.
  - `FADR = deliveries delivered on their first real attempt / deliveries whose first real attempt fell on the day`; a "real" attempt excludes `NotAttempted` (`domains/logistics/delivery-attempts-rescheduling.md`); deliveries without an outcome yet are excluded until they have one.
  - `OnTimeRate = Delivered with DeliveredAt <= PromisedBy / Delivered with a PromisedBy`, cohort = Cairo day of `PromisedBy`.
  - `RtoRate = ReturnedToHub / final states`, cohort as `SuccessRate`.
  - `AttemptsPerDelivered = real attempts / Delivered`.
- Every count uses the event's `OccurredAt` bucketed with `DayBounds(Day, "Africa/Cairo")` (`backend/data/time-zones.md`); never `ReceivedAt`, never UTC dates.
- The KPI job assumes a delivery also writes an attempt row with `Outcome = 'Delivered'` (the `Outcome` column of `domains/logistics/proof-of-delivery.md`); a project that writes only failures derives the success rows from `DeliveryEvents`.
- Every summary row carries `TenantId`; hub and branch managers read only their scope (`backend/auth/scoped-access.md`); a driver reads only his own scorecard (driver id from the session), never other drivers' names or numbers.
- Range queries are capped at 366 days and validated at the edge (`400 VALIDATION_FAILED`).

### Standard — adds

- Attribution table (data, per tenant): `Customer` for `Refused`, `WrongAddress`, `NoCash`, `Closed`, `CustomerRescheduled`; `Ops` for `NotAttempted` (route overload, vehicle failure) unless the supervisor stamps `AttributedTo = 'Driver'` (he skipped stops); `CustomerNotAnswering` is `Customer` unless a review upholds the customer's dispute, which stamps `AttributedTo = 'Driver'` on that attempt; the stamp overrides the table.
- The driver scorecard counts in its denominator only attempts he made (by `DeliveryAttempts.DriverId`, not the delivery's current driver) and in its failures only `Driver`-attributed ones; customer-caused failures are shown, not scored.
- Ranking needs at least N real attempts in the period (default 50) and compares within the peer group (zone and vehicle type); below N the driver shows "not enough deliveries", not 100%.
- Daily summaries `CourierDailyStats(TenantId, Day, HubId, ZoneId, DriverId, MerchantId, …counts)` store counts, never percentages; rates are computed when read, so sums over weeks stay correct.
- A late or corrected event marks its Cairo day dirty (`DirtyDays`, `backend/reporting/dashboards-kpis.md`) in the same transaction; the job deletes and rebuilds that day's rows for the tenant; a nightly pass rebuilds the last 3 days.
- Merchant view: their own success, RTO and COD remittance figures per week, from the same rows filtered by `MerchantId`.

### Advanced — adds

- Hub dwell (inbound scan to outbound scan) and line-haul on-time from `domains/logistics/hubs-line-haul-manifests.md`; COD remittance days from collection to confirmed handover or deposit (`domains/logistics/cod-settlement.md`).
- Incentives read frozen period snapshots (`backend/reporting/report-snapshots.md`), so a later recompute never changes a paid bonus; corrections go to the next period.
- Anomaly alerts per hub or driver (sudden FADR drop, spike in `NotAttempted`, attempts clustered far from drop points) through `backend/reporting/metric-anomaly-alerts.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Delivered at 00:10 Cairo after a first attempt at 21:00 the day before | FADR: the cohort is the first attempt's day and it is not a first-attempt success; `SuccessRate`: counted on the delivery day |
| Offline app syncs Monday's failure on Wednesday | Monday marked dirty and rebuilt; Monday's FADR changes; a bonus snapshot already paid for Monday stays frozen |
| Driver with 3 deliveries, all successful | Scorecard shows "not enough deliveries" and no rank, not 100% at the top |
| 40% of a driver's failures are `WrongAddress` from one merchant | Not counted against the driver; shown on the merchant's report |
| First attempt by driver A, reassigned, delivered by driver B | A has one failed real attempt, B one successful; FADR for the delivery is a failure |
| `NotAttempted` on 30 parcels because the route was overloaded | Attributed `Ops`, excluded from the driver's score; shown against the plan |
| Hub manager of hub A requests hub B's stats or another tenant's | Scope filter returns nothing for B → `404` on a direct hub id; the tenant filter blocks the rest |
| Range of 2 years requested | `400 VALIDATION_FAILED` with `Params: { MaxDays: 366 }` |
| Data at 100×: 1M attempts a day, 20M events | Summary rows by `(TenantId, Day, HubId, ZoneId, DriverId, MerchantId)`; a dirty day rebuild reads one day's attempts on index `(TenantId, OccurredAt)`; dashboards read summaries only |
| Twice / parallel: the rebuild job runs twice for the same day | Each rebuild is delete-and-insert for `(TenantId, Day)` in one transaction under an advisory lock per tenant and day; the result is identical |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RebuildCourierDay(TenantId: string, Day: string) {
  const { Start, End } = DayBounds(Day, "Africa/Cairo")
  await db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`CourierDay:${TenantId}:${Day}`}))`)
    await Tx.delete(CourierDailyStats).where(and(eq(CourierDailyStats.TenantId, TenantId), eq(CourierDailyStats.Day, Day)))
    await Tx.execute(sql`
      INSERT INTO "CourierDailyStats" ("TenantId", "Day", "HubId", "ZoneId", "DriverId", "MerchantId", "RealAttempts", "FirstRealAttempts", "FirstAttemptDelivered", "Delivered", "DriverFailures", "CustomerFailures")
      SELECT ${TenantId}::uuid, ${Day}::date, D."HubId", D."ZoneId", A."DriverId", D."MerchantId",
        count(*) FILTER (WHERE A."Reason" IS DISTINCT FROM 'NotAttempted'),
        count(*) FILTER (WHERE A."IsFirstReal"),
        count(*) FILTER (WHERE A."IsFirstReal" AND A."Outcome" = 'Delivered'),
        count(*) FILTER (WHERE A."Outcome" = 'Delivered'),
        count(*) FILTER (WHERE coalesce(A."AttributedTo", R."Attribution") = 'Driver'),
        count(*) FILTER (WHERE coalesce(A."AttributedTo", R."Attribution") = 'Customer')
      FROM (
        SELECT X.*, X."Reason" IS DISTINCT FROM 'NotAttempted' AND NOT EXISTS (
          SELECT 1 FROM "DeliveryAttempts" P WHERE P."TenantId" = X."TenantId" AND P."DeliveryId" = X."DeliveryId"
            AND P."AttemptNo" < X."AttemptNo" AND P."Reason" IS DISTINCT FROM 'NotAttempted') AS "IsFirstReal"
        FROM "DeliveryAttempts" X
        WHERE X."TenantId" = ${TenantId} AND X."OccurredAt" >= ${Start} AND X."OccurredAt" < ${End}
      ) A
      JOIN "Deliveries" D ON D."Id" = A."DeliveryId" AND D."TenantId" = ${TenantId}
      LEFT JOIN "AttemptReasonAttribution" R ON R."TenantId" = ${TenantId} AND R."Reason" = A."Reason"
      GROUP BY D."HubId", D."ZoneId", A."DriverId", D."MerchantId"`)
  })
}
```

One set-based statement per day, whatever the volume; the `NOT EXISTS` probe uses the unique `(TenantId, DeliveryId, AttemptNo)` index. Rows hold counts; rates are divided when read. `AttributedTo` is stamped by the dispute review of `domains/logistics/delivery-attempts-rescheduling.md` (Advanced): an upheld "nobody came" dispute sets `Counts = false` for the customer and `AttributedTo = 'Driver'` for the score. Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables; the statement was run through drizzle-orm 0.45 on postgres-js against PostgreSQL 16 with sample attempts, twice per day with identical results (a `NotAttempted` before a delivery still counts as a first-attempt success; a 22:10 UTC delivery in March lands on the next Cairo day).

Other stacks: the same SQL; any scheduler that drains dirty days.

## Verify

- [ ] `[M]` A delivery cancelled before pickup changes no rate.
- [ ] `[M]` Daily totals for a day equal a direct count over `DeliveryAttempts` for that Cairo day.
- [ ] `[S]` A failure synced two days late changes that day's FADR after the dirty-day job, and the job is idempotent.
- [ ] `[S]` A driver's `WrongAddress` failures do not lower his score; a `NotAttempted` stamped `Driver` does.
- [ ] `[A]` Recomputing a paid incentive period leaves its snapshot unchanged.

## Pitfalls

- **Percentages stored per day and averaged** → weekly rates wrong by volume → store counts, divide on read.
- **Bucketing by `ReceivedAt` or UTC date** → offline syncs and night deliveries land on the wrong day → `OccurredAt` in Cairo.
- **Scoring drivers on every failure** → drivers punished for wrong addresses and refusals → attribution table.
- **Ranking drivers across zones** → downtown bikes beat village vans by geography → peer groups and minimum volume.

## Related

`backend/reporting/kpi-catalog.md` · `backend/reporting/dashboards-kpis.md` · `backend/reporting/report-snapshots.md` · `backend/reporting/metric-anomaly-alerts.md` · `domains/logistics/delivery-attempts-rescheduling.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/hubs-line-haul-manifests.md` · `domains/logistics/cod-settlement.md`
