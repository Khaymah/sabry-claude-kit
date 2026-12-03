# Technician scheduling

- **Situation:** planning field technicians' days: the customer picks a visit window (من 9 لـ 12), how many jobs a zone can take per window, skills and certificates (gas, elevators, a brand's training), travel time between sites, technician leave, an urgent breakdown squeezed into a full day, Friday and Ramadan hours, "the technician has two visits at the same time".
- **Skip when:** customers book a fixed slot with a named person at our premises (`domains/booking/availability.md`, `domains/booking/staff-resources-skills.md`); delivery route planning (`domains/logistics/delivery-assignment.md`).
- **Decision:** customers are promised a window, not a technician: booking a window takes job minutes from a per-zone, per-window capacity row by one conditional increment; the dispatcher (or an optimiser) later gives the visit a technician and a planned start inside the window, and that assignment is accepted only if the technician holds every required skill valid on the visit date and the exclusion constraint on his occupied time (travel before plus job duration) does not fire. Window lengths, capacities, durations, travel rules and codes are defaults when the project has none; the owner's planning rules win, while the constraint, the capacity guard and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One city, a few technicians, the dispatcher assigns by hand with clash checks |
| Standard | Windows with zone capacity, skills and certificates, durations by job type, leave and reassignment |
| Advanced | Route optimisation, real travel times from a maps provider, overtime approval, several branches |

## Rules

### Minimum — always, never cut

- Technician overlap is refused by the database: `EXCLUDE USING gist ("TenantId" WITH =, "TechnicianId" WITH =, tstzrange("OccupiedFrom", "OccupiedUntil", '[)') WITH &&) WHERE ("Status" IN ('Scheduled','Dispatched','EnRoute','OnSite'))` on `WorkOrderVisits`, with `CREATE EXTENSION btree_gist`; `23P01` → `409 TECHNICIAN_BUSY`.
- Occupied time = `[PlannedStart − Travel, PlannedStart + Duration)`; `PlannedStart` must fall inside the customer's window, else `400 VALIDATION_FAILED`; duration and travel come from the server (job type, asset count, zone), never from the request.
- Technician and visit are loaded with `TenantId`; another tenant's technician → `404 TECHNICIAN_NOT_FOUND`; an inactive one → `409 TECHNICIAN_INACTIVE`.
- Required skills come from the job type and the asset (brand, gas, height work); each must exist for the technician with `CertifiedUntil` on or after the visit's local date, else `409 TECHNICIAN_NOT_QUALIFIED`.
- Assignment edits carry the visit `Version`; a stale one → `409 EDIT_CONFLICT`.
- Dates and windows are built from the tenant zone (`Africa/Cairo`, DST-aware) per local day, never by adding 24 hours (`backend/data/time-zones.md`).

### Standard — adds

- Windows (default 09–12, 12–15, 15–18 local; Friday off) are `ZoneWindows (ZoneId, Day, WindowStart, WindowEnd, CapacityMinutes, BookedMinutes)` generated from technicians' shifts in the zone; booking takes `UPDATE … SET "BookedMinutes" = "BookedMinutes" + $m WHERE "BookedMinutes" + $m <= "CapacityMinutes" RETURNING`; no row → `409 WINDOW_FULL` with the next free windows. Cancelling or moving a visit gives the minutes back in the same transaction.
- Durations per job type (installation 120, repair 60, preventive 45 minutes by default) plus minutes per extra asset; the technician's actual times feed a monthly review of the defaults, never an automatic change.
- Travel before a visit: zone-to-zone minutes from a matrix table (default 30 within a zone, 60 across), computed before the transaction; a maps API call never runs inside it (`domains/maps/geocoding-distance.md`).
- Leave or sickness lists the technician's visits from that date; each is moved by one `UPDATE` of `TechnicianId` (the constraint checks the new one) or returned to `Unassigned` within its window; customers are told only if the window changes (`domains/booking/staff-resources-skills.md`).
- An urgent job inserted into a full day moves lower-priority visits by single `UPDATE`s, each within its window when possible; a visit pushed out of its window needs the customer's new window and a notification.
- Visits that end after the technician's shift end are flagged as overtime for approval (`domains/hr/overtime.md`).

### Advanced — adds

- An optimiser proposes sequences per technician for the next day; dispatchers accept per technician, each assignment still going through the same guarded update and constraint.
- Real travel times from a maps provider are cached per zone pair and hour band, refreshed nightly.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Window 09–12 with 600 capacity minutes, 540 booked, a 90-minute installation asked | `409 WINDOW_FULL`; a 60-minute repair still fits |
| Two call-centre agents book the last 60 minutes of a window at once | The conditional increment passes once; the other gets `409 WINDOW_FULL` |
| Technician has 10:00–11:00 in Nasr City; a visit at 11:00 in Maadi with 60 minutes travel | Occupied 10:00–12:00 overlaps → `409 TECHNICIAN_BUSY`; 12:00 is accepted |
| Gas certificate expires 2026-06-30; visit on 2026-07-01 | `409 TECHNICIAN_NOT_QUALIFIED`; a visit on 30 June is accepted |
| Planned start 12:30 for a 09–12 window | `400 VALIDATION_FAILED` (`outside_window`) |
| Technician off sick with 7 visits tomorrow | 7 visits listed; moved one by one, those with no free qualified technician go back to `Unassigned` and the dispatcher calls the customers |
| Spring DST night in April; window 09–12 local | Window instants built from the local date and zone, so the window is still 3 local hours |
| Another tenant's technician id, or a body with `DurationMinutes: 5` | `404 TECHNICIAN_NOT_FOUND`; duration ignored (server value) |
| Data at 100×: 600 technicians, 5,000 visits a day, dispatcher drags visits on a Gantt board | Each drag is one guarded `UPDATE`; the gist index keeps the overlap check per technician cheap; the board loads one day per branch on `(TenantId, TechnicianId, OccupiedFrom)` |
| Twice / parallel: two dispatchers give the same technician two visits at 14:00 | One commits; the other gets `23P01` → `409 TECHNICIAN_BUSY` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function BookWindow(Tx: TTx, TenantId: string, ZoneWindowId: string, Minutes: number) {
  const [W] = await Tx.update(ZoneWindows).set({ BookedMinutes: sql`${ZoneWindows.BookedMinutes} + ${Minutes}::int` })
    .where(and(eq(ZoneWindows.TenantId, TenantId), eq(ZoneWindows.Id, ZoneWindowId), sql`${ZoneWindows.BookedMinutes} + ${Minutes}::int <= ${ZoneWindows.CapacityMinutes}`))
    .returning({ WindowStart: ZoneWindows.WindowStart, WindowEnd: ZoneWindows.WindowEnd })
  if (!W) throw new AppError("WINDOW_FULL", 409)
  return W
}

export async function AssignVisit(TenantId: string, VisitId: string, Version: number, TechnicianId: string, PlannedStart: Date, Plan: { DurationMin: number; TravelMin: number; Skills: string[]; LocalDate: string }) {
  try {
    return await db.transaction(async (Tx) => {
      const [Tech] = await Tx.select({ IsActive: Technicians.IsActive }).from(Technicians).where(and(eq(Technicians.TenantId, TenantId), eq(Technicians.Id, TechnicianId)))
      if (!Tech) throw new AppError("TECHNICIAN_NOT_FOUND", 404)
      if (!Tech.IsActive) throw new AppError("TECHNICIAN_INACTIVE", 409)
      const Held = Plan.Skills.length === 0 ? [] : await Tx.selectDistinct({ SkillCode: TechnicianSkills.SkillCode }).from(TechnicianSkills)
        .where(and(eq(TechnicianSkills.TenantId, TenantId), eq(TechnicianSkills.TechnicianId, TechnicianId), inArray(TechnicianSkills.SkillCode, Plan.Skills),
          or(isNull(TechnicianSkills.CertifiedUntil), gte(TechnicianSkills.CertifiedUntil, Plan.LocalDate))))
      if (Held.length < new Set(Plan.Skills).size) throw new AppError("TECHNICIAN_NOT_QUALIFIED", 409)
      const [V] = await Tx.update(WorkOrderVisits).set({
        TechnicianId, Status: "Scheduled", StatusRank: 1, PlannedStart,
        OccupiedFrom: new Date(PlannedStart.getTime() - Plan.TravelMin * 60_000),
        OccupiedUntil: new Date(PlannedStart.getTime() + Plan.DurationMin * 60_000),
        Version: sql`${WorkOrderVisits.Version} + 1`,
      }).where(and(eq(WorkOrderVisits.TenantId, TenantId), eq(WorkOrderVisits.Id, VisitId), eq(WorkOrderVisits.Version, Version),
        inArray(WorkOrderVisits.Status, ["Unassigned", "Scheduled"]), lte(WorkOrderVisits.WindowStart, PlannedStart), gt(WorkOrderVisits.WindowEnd, PlannedStart)))
        .returning()
      if (!V) {
        const [Cur] = await Tx.select({ WindowStart: WorkOrderVisits.WindowStart, WindowEnd: WorkOrderVisits.WindowEnd }).from(WorkOrderVisits)
          .where(and(eq(WorkOrderVisits.TenantId, TenantId), eq(WorkOrderVisits.Id, VisitId)))
        if (!Cur) throw new AppError("VISIT_NOT_FOUND", 404)
        if (PlannedStart < Cur.WindowStart || PlannedStart >= Cur.WindowEnd) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "PlannedStart", Code: "outside_window" }])
        throw new AppError("EDIT_CONFLICT", 409)
      }
      return V
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("TECHNICIAN_BUSY", 409)
    throw Err
  }
}
```

`BookWindow` runs in the transaction that creates the visit with its `ZoneWindowId` and window. When the guarded update matches nothing, `AssignVisit` re-reads the visit only to explain the refusal: `404 VISIT_NOT_FOUND`, `400 outside_window`, else `409 EDIT_CONFLICT` (stale version or a visit already past `Scheduled`). `PgCode` reads the SQLSTATE from `cause`, because drizzle-orm 0.44+ wraps driver errors in `DrizzleQueryError`. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16: five parallel assignments of one technician at one time gave one success and four `TECHNICIAN_BUSY`; a certificate ending 30 June refused a 1 July visit; a window with 60 free minutes took one of two 60-minute bookings and refused a 90-minute one.

Other stacks: the same constraint and conditional capacity update; an optimiser (OR-Tools, a vendor API) only proposes, the database decides.

## Verify

- [ ] `[M]` 20 parallel assignments of one technician at the same time: one succeeds, 19 `409 TECHNICIAN_BUSY`.
- [ ] `[M]` An expired certificate blocks the assignment on the visit date and not the day before.
- [ ] `[S]` 30 parallel window bookings never push `BookedMinutes` above capacity; cancellations return the minutes.
- [ ] `[S]` Sick-day reassignment moves or unassigns every visit; none is lost or double-booked.
- [ ] `[A]` Optimiser output applied for 100 technicians produces no constraint violations.

## Pitfalls

- **Promising a named technician at a fixed minute** → every late job breaks the next promise → windows plus zone capacity.
- **Clash check in JS over the technician's day** → two dispatchers double-book → exclusion constraint.
- **Travel time left out of the occupied range** → back-to-back visits in different districts → travel before the visit inside the range.
- **Maps API called inside the assignment transaction** → locks held during a slow call → compute travel first.

## Related

`domains/field-service/work-orders-dispatch.md` · `domains/booking/double-booking.md` · `domains/booking/staff-resources-skills.md` · `domains/maps/geocoding-distance.md` · `domains/hr/overtime.md` · `backend/data/time-zones.md`
