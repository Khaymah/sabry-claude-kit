# Production scheduling and capacity

- **Situation:** "هل المكن يستحمل الطلبيات دي؟", load vs capacity per machine and day, shifts ("ورديات") including night shifts, overtime and extra Saturday shifts, holidays and Eid closures, Gantt boards, dragging an operation to another time, a machine breakdown that pushes everything back, bottlenecks, "the plan says 26 hours of work on a 24-hour day".
- **Skip when:** output is limited by labour only and planned by the supervisor on paper, or each order runs on a dedicated line with no shared machines (MRP dates are enough).
- **Decision:** capacity is computed, never typed: per work centre and local day, the shifts of its calendar (start and end as minutes from that day's midnight, overnight shifts ending after 1,440) converted to instants in the tenant's zone, minus breaks, holidays and downtime, times machines and utilisation; load is the order operations' standard seconds divided by efficiency; finite schedules are rows with a `tstzrange` slot per machine that an exclusion constraint keeps from overlapping, moved only by version-checked updates. Shift patterns, frozen window and priority rules the owner or planner sets win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Load vs capacity report per work centre and day (infinite loading) |
| Standard | Shift calendars, backward/forward scheduling, finite slots per machine, dispatch lists, drag-and-drop with conflict checks |
| Advanced | Optimising sequence (setup families), frozen zone, automatic rescheduling after breakdowns, several plants |

## Rules

### Minimum — always, never cut

- Shifts are `WorkCentreShifts(TenantId, CalendarId, Weekday, StartMinute, EndMinute, BreakMinutes)` with `0 ≤ StartMinute < EndMinute ≤ 2,880` and `EndMinute − StartMinute ≤ 1,440`; a night shift 22:00–06:00 is 1,320–1,800 on its start day.
- Shift instants are built in SQL as `(Day + StartMinute minutes) AT TIME ZONE <tenant zone>`, so a night shift on the Cairo DST night is 7 or 9 real hours; never a fixed `+02:00` (`backend/data/time-zones.md`).
- Holidays and extra working days come from the tenant calendar (`backend/data/working-days-holidays-calendar.md`); an extra working day uses the shifts of the owner's reference weekday (default Sunday).
- Load in seconds = `ceil(StdSeconds × 10,000 ÷ EfficiencyBps)` (`domains/manufacturing/work-centres-routing.md`); capacity and load are integers; a date range is at most 366 days → else `400 VALIDATION_FAILED`.
- Work centres, calendars and schedule rows load through the tenant and plant filter; a foreign id → `404`.

### Standard — adds

- `ScheduledOperations(Id, TenantId, ProductionOrderOperationId, WorkCentreId, MachineNo, Slot tstzrange, Version, IsFrozen)`, one per order operation (unique), with `CREATE EXTENSION btree_gist` and `EXCLUDE USING gist ("TenantId" WITH =, "WorkCentreId" WITH =, "MachineNo" WITH =, "Slot" WITH &&)`; a clash (`23P01`) → `409 SLOT_TAKEN`.
- Backward scheduling from the order's due date: last operation ends before due minus a buffer, each earlier one ends before the next starts minus move and queue time; if the first operation would start before now, schedule forward from now and flag the order `Late` with the projected finish.
- A slot spans only shift time: an operation longer than the remaining shift continues in the next shift, stored as several slot rows of one operation (`Part` 1, 2, …).
- Moves from the Gantt send the row's `Version`; `UPDATE … WHERE "Version" = $v` → no row is `409 EDIT_CONFLICT` with the current slot (`backend/data/concurrency.md`).
- Downtime (breakdowns, planned maintenance from `domains/manufacturing/maintenance-cmms.md`) removes capacity; scheduled operations overlapping new downtime are flagged `NeedsReschedule`, never silently shifted.
- Adding a holiday after scheduling flags the operations on that day the same way.
- Dispatch list per work centre: released operations whose previous step is done, ordered by the planner's rule (default: scheduled start, then due date, then order number).

### Advanced — adds

- Frozen window: slots starting within the next N hours (default 24) are `IsFrozen`; automatic replanning skips them; only a planner with the right can move them.
- Sequencing by setup family (same colour, same mould) to cut changeovers; the saving is shown before the planner accepts.
- Rescheduling after a breakdown runs as a job per work centre under an advisory lock, writing a proposal the planner accepts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Night shift 22:00–06:00 on the last Thursday of October (DST ends) | 9 hours of capacity (minus breaks); on the April change night, 7 hours |
| Shift 00:30–08:30 on the night clocks jump from 00:00 to 01:00 | 00:30 does not exist; Postgres reads it with the pre-change offset (= 01:30 summer time), so the shift is 7 real hours, never an error |
| 2 machines, two 8-hour shifts with 30-minute breaks, utilisation 9,000 bps | `(450 + 450) × 2 × 0.9` = 1,620 minutes on that day |
| Operation of 14 hours on a work centre with 8-hour shifts | Split into slot parts across shifts; parts share the order operation id |
| Eid declared after the schedule was built | Operations on those days flagged `NeedsReschedule`; capacity report shows zero for them |
| First operation would have to start yesterday to meet the due date | Scheduled forward from now; order flagged `Late` with the projected finish |
| Range of 3 years requested for the load report | `400 VALIDATION_FAILED`: at most 366 days |
| Planner moves a slot of another tenant's work centre by id | `404`; nothing moves |
| Data at 100× (400 work centres, 60,000 scheduled slots, load report for 90 days) | Capacity from one set query over shifts × days; load grouped in SQL by work centre and local day on `(TenantId, WorkCentreId, lower("Slot"))`; the Gantt reads a window, never all slots |
| Twice / parallel: two planners drag different operations into the same machine slot | Exclusion constraint lets one commit; the other gets `409 SLOT_TAKEN` |
| Twice / parallel: planner moves a slot that the reschedule job just moved | `Version` mismatch → `409 EDIT_CONFLICT` with the current slot |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CapacityMinutes(Tx: TTx, TenantId: string, WorkCentreId: string, From: string, To: string, Zone: string) {
  return Tx.execute(sql`
    SELECT D::date AS "Day",
      FLOOR(SUM(GREATEST(EXTRACT(EPOCH FROM
        ((D::date + S."EndMinute" * interval '1 minute') AT TIME ZONE ${Zone})
        - ((D::date + S."StartMinute" * interval '1 minute') AT TIME ZONE ${Zone})) / 60 - S."BreakMinutes", 0))
        * W."Machines" * W."UtilisationBps" / 10000)::bigint AS "Minutes"
    FROM generate_series(${From}::date, ${To}::date, interval '1 day') D
    JOIN "WorkCentres" W ON W."TenantId" = ${TenantId} AND W."Id" = ${WorkCentreId}
    LEFT JOIN "ExtraWorkingDays" E ON E."CalendarId" = W."CalendarId" AND E."Day" = D::date
    JOIN "WorkCentreShifts" S ON S."TenantId" = W."TenantId" AND S."CalendarId" = W."CalendarId"
      AND S."Weekday" = CASE WHEN E."Day" IS NULL THEN EXTRACT(DOW FROM D)::int ELSE 0 END
    WHERE NOT EXISTS (SELECT 1 FROM "Holidays" H WHERE H."CalendarId" = W."CalendarId" AND H."Day" = D::date)
    GROUP BY D::date, W."Machines", W."UtilisationBps"
    ORDER BY 1`)
}

export async function MoveSlot(Tx: TTx, TenantId: string, SlotId: string, Version: number, StartAt: Date, EndAt: Date) {
  if (!(EndAt > StartAt) || EndAt.getTime() - StartAt.getTime() > 7 * 86_400_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "EndAt", Code: "invalid_range" }])
  try {
    const Rows = await Tx.execute(sql`
      UPDATE "ScheduledOperations" SET "Slot" = tstzrange(${StartAt.toISOString()}::timestamptz, ${EndAt.toISOString()}::timestamptz, '[)'), "Version" = "Version" + 1
      WHERE "TenantId" = ${TenantId} AND "Id" = ${SlotId} AND "Version" = ${Version} AND NOT "IsFrozen"
      RETURNING "Version"`)
    if (Rows.length > 0) return Rows[0]
  } catch (E) {
    const Pg = E as { code?: string; cause?: { code?: string } }
    if ((Pg.cause?.code ?? Pg.code) === "23P01") throw new AppError("SLOT_TAKEN", 409)
    throw E
  }
  const Current = await Tx.execute(sql`SELECT "Slot", "Version", "IsFrozen" FROM "ScheduledOperations" WHERE "TenantId" = ${TenantId} AND "Id" = ${SlotId}`)
  if (Current.length === 0) throw new AppError("SLOT_NOT_FOUND", 404)
  throw new AppError(Current[0].IsFrozen ? "SLOT_FROZEN" : "EDIT_CONFLICT", 409, Current[0])
}
```

`From`–`To` is validated to at most 366 days and `Zone` comes from the tenant row, not the request. drizzle-orm 0.44+ wraps driver errors, so the PostgreSQL code is read from `cause` first; dates are passed as ISO strings with `::timestamptz` because the postgres driver rejects a raw `Date` in a `sql` template. A failed statement aborts the transaction in Postgres, so `MoveSlot` runs in its own transaction (or a savepoint) when the caller wants to continue after `SLOT_TAKEN`. Downtime is subtracted from these minutes in the load report by a second grouped query on the downtime table.

Other stacks: APS tools do finite scheduling better at scale; keep the exclusion constraint as the last guard even when an external solver proposes the plan.

## Verify

- [ ] `[M]` Capacity for a night shift on both 2026 Cairo DST change nights is 7 h and 9 h; on other nights 8 h.
- [ ] `[M]` A holiday day shows zero capacity; an extra working Saturday shows the reference day's shifts.
- [ ] `[S]` Two parallel moves into one machine slot: exactly one commits.
- [ ] `[S]` A stale Gantt move returns `409 EDIT_CONFLICT` with the current slot.
- [ ] `[A]` Automatic rescheduling never moves a frozen slot.

## Pitfalls

- **Capacity typed as "8 hours a day" on the work centre** → holidays, night shifts and DST ignored → computed from the calendar.
- **Shift times converted with a fixed offset** → one hour wrong half the year → `AT TIME ZONE` with the zone name.
- **Overlap check in JS before insert** → two planners both pass → exclusion constraint.
- **Downtime auto-shifting every later operation** → the floor's plan changes under them → flag and let the planner accept.

## Related

`domains/manufacturing/work-centres-routing.md` · `domains/manufacturing/material-requirements-planning.md` · `domains/manufacturing/maintenance-cmms.md` · `backend/data/working-days-holidays-calendar.md` · `backend/data/time-zones.md` · `backend/data/concurrency.md` · `domains/booking/double-booking.md`
