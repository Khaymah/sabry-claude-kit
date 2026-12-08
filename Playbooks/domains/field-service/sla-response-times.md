# Field SLA: response and fix times

- **Situation:** service contracts that promise "technician on site within 4 hours for critical calls" or "next business day" (زمن الاستجابة), hospitals and data centres on 24/7 terms, offices on working hours, when the clock starts and stops, arrival proved by GPS, the customer not letting the technician in, waiting for parts, temporary fix vs final fix, monthly compliance reports and penalty deductions in the contract.
- **Skip when:** there is no promised time to the customer; internal targets only need `backend/workflows/sla-timers.md`. Helpdesk first-reply SLAs: `domains/support/helpdesk-tickets.md`.
- **Decision:** each work order gets `SlaClocks` rows from `backend/workflows/sla-timers.md` for `Response`, `Restore` and `Resolve`, with targets and calendar from the contract and priority stored at creation; the clock starts at the call's server time, `Response` stops only at the first on-site arrival (marked verified when the GPS fix is within the site geofence with good accuracy and no mock location), only customer-caused waits pause it, and monthly compliance and penalties are computed from the stored clocks, capped as the contract says, and issued as credit notes. Targets, geofence, pause reasons and penalty rates are the contract's when stated and defaults otherwise; stored clocks, evidence and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One response target per priority, measured from creation to arrival |
| Standard | Contract-specific targets and calendars, verified arrival, pauses, restore and resolve |
| Advanced | Penalty calculation, customer compliance portal, breach prediction and escalation |

## Rules

### Minimum — always, never cut

- Clocks use the shared calendar module and stored `DueAt` of `backend/workflows/sla-timers.md`; screens, reports and penalties read the same stored columns.
- Clock start is the work order's `ReportedAt` = server time at creation; an earlier call time (logged late by an agent) may be set only by a supervisor, with a reason, never later than creation.
- Targets come from the contract (`domains/field-service/service-contracts-amc.md`) and the work order's priority at creation; a work order with no contract uses the tenant default policy.
- `Response` stops at the first `OnSite` event of any visit of the work order, by `UPDATE … WHERE "Metric" = 'Response' AND "StoppedAt" IS NULL AND "PausedAt" IS NULL`; later arrivals change nothing.
- Arrival time is the device time clamped to the server time and never before `StartedAt`; both are stored (`domains/field-service/work-orders-dispatch.md`).
- Clocks are read through their work order with `TenantId`; another tenant's id → `404`; a customer portal shows only that customer's clocks.

### Standard — adds

- Verified arrival: GPS fix within 150 m of the site's stored location, accuracy at most 100 m, mock-location flag off (`mobile/background-location.md`); otherwise the clock still stops with `StopVerified = false`, and unverified stops are listed for supervisor review before any penalty report.
- Pauses only for customer-caused waits with evidence (`NoAccess`, `CustomerAbsent`, customer asked for a later time, recorded with a photo or a call log); a pause on `Response` is resumed before the arrival stops it.
- Waiting for parts never pauses `Response`; it pauses `Resolve` only when the contract says so.
- `Restore` stops when the report says the equipment runs again (temporary fix); `Resolve` stops when the work order completes with outcome `Fixed` (`domains/field-service/service-reports-signature.md`).
- Priority raised after creation recomputes `DueAt` from the original start (`backend/workflows/sla-timers.md`); priority lowered by the customer is recorded with who asked.
- Reminders before `DueAt` (dispatcher at −60 minutes, supervisor at −15) follow `backend/workflows/reminders-escalations.md`.

### Advanced — adds

- Penalties: per breached clock a contract rate in basis points of the month's fee, capped per month (default cap 10%), computed after month end from stored clocks, reviewed, then issued as one credit note per contract (`domains/accounting/credit-notes.md`); penalty terms are contract rows confirmed by the owner.
- Monthly compliance per customer and priority, first-time-fix rate and average response from stored clocks (`backend/reporting/report-definitions.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Hospital P1 at 02:00 Friday, 4 hours 24/7 | `DueAt` 06:00 Friday; arrival 05:40 → met |
| Office P2, 8 business hours, Sunday–Thursday 09:00–17:00, logged Thursday 15:00 | `DueAt` Sunday 15:00 Cairo |
| Technician taps "arrived" 2 km from the site | Clock stops with `StopVerified = false`; listed for review before penalties |
| Customer not home at 11:00, technician returns at 15:00 | Pause 11:00–15:00 with photo evidence; `DueAt` moves by the paused business minutes |
| Second visit arrives after the first already stopped `Response` | No change to `Response`; it may stop `Restore` or `Resolve` |
| Agent logs at 10:30 a call received at 09:50 and tries to set 09:50 | Refused without the supervisor permission; with it, saved with the reason |
| P1 contract, fee 50,000 EGP, 3 breaches at 200 bps each, cap 1,000 bps | Penalty 600 bps = 3,000 EGP; with 7 breaches capped at 5,000 EGP |
| Another tenant's work order id in the portal | `404`; clocks are reached only through the customer's own work orders |
| Data at 100×: 2M open clocks across tenants, breach job each minute | Partial index on open clocks by `DueAt`, guarded batch updates of 1,000 (`backend/workflows/sla-timers.md`); the penalty job aggregates one month per contract with `GROUP BY` |
| Twice / parallel: two technicians of the same work order arrive and sync at once | Guarded `StoppedAt IS NULL`: the first committed arrival stops the clock, the other is a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function DistanceMeters(A: { Lat: number; Lng: number }, B: { Lat: number; Lng: number }) {
  const Rad = Math.PI / 180
  const H = Math.sin(((B.Lat - A.Lat) * Rad) / 2) ** 2 + Math.cos(A.Lat * Rad) * Math.cos(B.Lat * Rad) * Math.sin(((B.Lng - A.Lng) * Rad) / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.sqrt(H))
}

export async function StopResponseOnArrival(Tx: TTx, TenantId: string, WorkOrderId: string, Site: { Lat: number; Lng: number } | null, Fix: { At: Date; Lat: number; Lng: number; AccuracyM: number; IsMock: boolean }) {
  const Verified = Site !== null && !Fix.IsMock && Fix.AccuracyM <= 100 && DistanceMeters(Site, Fix) <= 150
  const [Clock] = await Tx.update(SlaClocks).set({ StoppedAt: sql`GREATEST(${SlaClocks.StartedAt}, ${Fix.At.toISOString()}::timestamptz)`, StopVerified: Verified })
    .where(and(eq(SlaClocks.TenantId, TenantId), eq(SlaClocks.EntityType, "WorkOrder"), eq(SlaClocks.EntityId, WorkOrderId),
      eq(SlaClocks.Metric, "Response"), isNull(SlaClocks.StoppedAt), isNull(SlaClocks.PausedAt)))
    .returning({ DueAt: SlaClocks.DueAt, StoppedAt: SlaClocks.StoppedAt, StopVerified: SlaClocks.StopVerified })
  return Clock ? { Met: Clock.StoppedAt! <= Clock.DueAt, Verified: Clock.StopVerified } : null
}

export function MonthlyPenalty(FeeMinor: bigint, Breaches: number, PerBreachBps: number, CapBps: number) {
  if (!Number.isInteger(Breaches) || Breaches < 0) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Breaches", Code: "out_of_range" }])
  const Bps = BigInt(Math.min(Breaches * PerBreachBps, CapBps))
  return (FeeMinor * Bps + 5_000n) / 10_000n
}
```

`StopResponseOnArrival` runs in the transaction of `ApplyVisitEvent` when a visit first reaches `OnSite`; a paused clock is resumed first (`ResumeClock` of `backend/workflows/sla-timers.md`), then stopped. `Fix.At` is already clamped to the server time by `ApplyVisitEvent`; `GREATEST` keeps the stop from falling before `StartedAt`. A `null` return means the clock was already stopped, so a duplicate arrival does nothing. `StopVerified` is a column this file adds to `SlaClocks`. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16 and Bun: two parallel arrivals stopped the clock once; a fix 2 km away stopped it unverified; the penalty row above gave 3,000 and 5,000 EGP.

Other stacks: PostGIS `ST_DWithin` replaces `DistanceMeters` when sites live in a spatial column (`domains/maps/geocoding-distance.md`).

## Verify

- [ ] `[M]` The work-order screen, the customer portal and the monthly report show the same due and stop times.
- [ ] `[M]` A second arrival never moves `StoppedAt`.
- [ ] `[S]` An arrival 2 km away is stored unverified and appears on the review list.
- [ ] `[S]` A customer-caused pause moves `DueAt` by exactly the paused business minutes; a parts wait does not move `Response`.
- [ ] `[A]` Penalties never exceed the contract cap and are issued once per contract per month.

## Pitfalls

- **Response stopped at assignment or at "on my way"** → reports always green, customers furious → stop at arrival.
- **Every wait pauses the clock** → SLA can never breach → customer-caused waits with evidence only.
- **Trusting the "arrived" tap alone** → arrivals logged from the café → geofence, accuracy and mock flag.
- **Penalties computed live from current contract terms** → last year's credits change → stored clocks and dated contract rows.

## Related

`backend/workflows/sla-timers.md` · `backend/workflows/reminders-escalations.md` · `domains/field-service/service-contracts-amc.md` · `domains/field-service/work-orders-dispatch.md` · `mobile/background-location.md` · `domains/accounting/credit-notes.md`
