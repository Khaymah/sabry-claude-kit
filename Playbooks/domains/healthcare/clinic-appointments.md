# Clinic appointments

- **Situation:** booking a doctor's slot (كشف), receptionist booking by phone for a patient, walk-ins (من غير ميعاد), queue numbers (الدور), check-in, "the doctor allows two extra patients a day", no-shows, patients who arrive late.
- **Skip when:** the clinic only takes walk-ins with a paper queue, or an external hospital system owns appointments and we mirror it.
- **Decision:** a timed appointment is a booking row guarded by the exclusion constraint in `domains/booking/double-booking.md`; overbook appointments and walk-ins do not occupy the slot range and are capped by an atomic counter on the doctor's session row, and the day's queue number comes from that same row. Statuses, grace minutes, limits and codes the owner stated or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One doctor or a few, timed appointments only, staff books |
| Standard | Walk-ins and a queue, overbook allowance, online booking by patients, no-show tracking |
| Advanced | Many branches, no-show policies that restrict booking, live queue screen, SMS "your turn is near" |

## Rules

### Minimum — always, never cut

- Availability and slot generation: `domains/booking/availability.md`. Overlap protection: `domains/booking/double-booking.md`. Cancel, move, deposits: `domains/booking/cancellations.md`. This file adds only clinic specifics.
- The patient on an appointment is a `PatientId` resolved server-side (by search, then explicit choice), never a free-text name; one phone may belong to several family members, so phone is not a unique key for patients.
- Every query filters by `TenantId` and the user's branch scope (`backend/auth/scoped-access.md`); a receptionist of branch A cannot book or see branch B's doctors.
- Status moves are conditional updates on the current status (`Booked → CheckedIn → InConsultation → Completed`, `Booked → NoShow`, `Booked → Cancelled`); a status the row is not in → `409 APPOINTMENT_STATE` with the current status.
- The overlap constraint is the one from `double-booking.md` adapted to clinic columns: `EXCLUDE USING gist ("TenantId" WITH =, "DoctorId" WITH =, tstzrange("StartsAt", "EndsAt", '[)') WITH &&) WHERE ("Status" IN ('Booked','CheckedIn','InConsultation','Completed') AND "Kind" = 'Timed' AND NOT "IsOverbook")`, with `btree_gist`; `23P01` → `409 SLOT_TAKEN`.
- Times are `timestamptz`; the clinic day and the display use the branch zone (`Africa/Cairo` by default, `backend/data/time-zones.md`).

### Standard — adds

- A `DoctorSessions` row per doctor, branch and clinic session (e.g. Sunday 17:00–22:00) holds `OverbookLimit`, `OverbookUsed`, `WalkInLimit`, `WalkInUsed`, `NextQueueNo`. Created when the schedule is materialised (`domains/healthcare/doctor-schedules.md`). Every booking write reads its session with `FOR SHARE` (or goes through the conditional counter `UPDATE`) and requires `Status = 'Open'`, so leave added at the same moment cannot miss it.
- Overbook appointments set `IsOverbook = true` and are excluded from the exclusion constraint's `WHERE`; they are allowed only by `UPDATE "DoctorSessions" SET "OverbookUsed" = "OverbookUsed" + 1 WHERE "OverbookUsed" < "OverbookLimit" RETURNING`, in the same transaction as the insert. Only roles with `Appointments.Overbook` may create them.
- Walk-ins are appointments with `Kind = 'WalkIn'`, `StartsAt` null and a queue number; the same conditional counter caps them.
- Queue numbers are assigned at check-in (not at booking) by `UPDATE … SET "NextQueueNo" = "NextQueueNo" + 1 RETURNING "NextQueueNo"` on the session row, with unique `(TenantId, DoctorSessionId, QueueNo)`. The session, not the calendar date, scopes the number, so a 20:00–01:00 session keeps one sequence.
- The queue order is: checked-in timed appointments whose time has come, by `StartsAt`, interleaved with walk-ins by `QueueNo`; the rule is one function, stated with the owner, and tested.
- No-show: a job marks `Booked` appointments `NoShow` when `StartsAt + GraceMinutes` (default 30) has passed and the session ended, by `UPDATE … WHERE "Status" = 'Booked'`; check-in after that is refused with 409 unless staff with `Appointments.LateCheckIn` reopens it, audited.
- A patient's no-show count is derived from appointment rows, not a mutable counter.

### Advanced — adds

- No-show policy as data: after N no-shows in M days, online booking requires a deposit or staff approval; evaluated at booking time, never retroactively cancelling existing bookings.
- Live queue screen fed by server events; it shows queue numbers, never patient names.
- "Your turn is near" notification enqueued once per appointment with a unique key (`domains/messaging/notifications.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Patient books online for 18:00 while reception books a walk-in at the same minute | Both succeed: the walk-in holds no slot range; the timed booking goes through the exclusion constraint alone |
| Overbook limit 2, two receptionists add the 2nd and 3rd overbook at once | The conditional increment lets one pass; the other gets `409 OVERBOOK_LIMIT` and its insert rolls back |
| Patient arrives 40 min late, grace 30, session still running | Still `Booked` (the no-show job runs only after the session ends): check-in succeeds and gets the next queue number. After the session ended and the job set `NoShow`: `409 APPOINTMENT_STATE` unless staff with `Appointments.LateCheckIn` reopens it, audited |
| No-show job and check-in for the same appointment at the same moment | Both are conditional on `Status = 'Booked'`; the first commit wins; if the job won, check-in affects 0 rows and returns `409 APPOINTMENT_STATE` with status `NoShow` |
| Night session 20:00–01:00 Cairo, walk-in at 00:20 | Belongs to the session that started the previous evening; queue number continues; reports group by session |
| Mother books for two children with her phone | Two patients, two appointments; search by phone shows all three people and staff picks one |
| Doctor arrives an hour late | Appointment times are not rewritten; the queue shows the delay and patients may be notified; moving times is an explicit reschedule |
| Session's `OverbookLimit` lowered below `OverbookUsed` | Existing overbooks stay; new ones are refused until `OverbookUsed < OverbookLimit` |
| Old appointments from before `DoctorSessions` existed | Backfill sessions from the appointments' dates, set counters from counted rows in the migration, before enabling the counter check |
| `PatientId` of another tenant or branch sent in the body | Not found through the scoped lookup: 404, nothing created |
| Data at 100×: 300 doctors, 20,000 appointments a day (7M a year) | Day view reads by `(TenantId, BranchId, DoctorId, StartsAt)` index, one doctor-day at a time; no-show job updates in batches of 1,000 through a partial index `(StartsAt) WHERE "Status" = 'Booked'` |
| Twice / parallel: "book" tapped twice by the patient | Same `Idempotency-Key` returns the first appointment; without one, the second hits the constraint against the first and gets 409 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AddOverbook(Ctx: TCtx, Input: TOverbookInput) {
  if (!Ctx.Can("Appointments.Overbook")) throw new AppError("FORBIDDEN", 403)
  return db.transaction(async (Tx) => {
    const [Session] = await Tx.update(DoctorSessions)
      .set({ OverbookUsed: sql`${DoctorSessions.OverbookUsed} + 1` })
      .where(and(
        eq(DoctorSessions.TenantId, Ctx.TenantId),
        inArray(DoctorSessions.BranchId, Ctx.BranchIds),
        eq(DoctorSessions.Id, Input.DoctorSessionId),
        eq(DoctorSessions.Status, "Open"),
        lt(DoctorSessions.OverbookUsed, DoctorSessions.OverbookLimit),
      ))
      .returning({ Id: DoctorSessions.Id, DoctorId: DoctorSessions.DoctorId, BranchId: DoctorSessions.BranchId, StartsAt: DoctorSessions.StartsAt, EndsAt: DoctorSessions.EndsAt })
    if (!Session) {
      const Seen = await ScopedSessionExists(Tx, Ctx, Input.DoctorSessionId)
      throw Seen ? new AppError("OVERBOOK_LIMIT", 409) : new AppError("NOT_FOUND", 404)
    }
    if (Input.StartsAt < Session.StartsAt || Input.EndsAt > Session.EndsAt || Input.EndsAt <= Input.StartsAt) throw new AppError("OUTSIDE_SESSION", 400)
    const Patient = await GetScopedPatient(Tx, Ctx, Input.PatientId)
    const [Row] = await Tx.insert(Appointments).values({
      TenantId: Ctx.TenantId, BranchId: Session.BranchId, DoctorSessionId: Session.Id, DoctorId: Session.DoctorId,
      PatientId: Patient.Id, StartsAt: Input.StartsAt, EndsAt: Input.EndsAt,
      Kind: "Timed", IsOverbook: true, Status: "Booked", CreatedBy: Ctx.UserId,
    }).returning()
    return Row
  })
}

export async function CheckIn(Ctx: TCtx, AppointmentId: string) {
  return db.transaction(async (Tx) => {
    const [Appt] = await Tx.update(Appointments).set({ Status: "CheckedIn", CheckedInAt: sql`now()` })
      .where(and(eq(Appointments.TenantId, Ctx.TenantId), inArray(Appointments.BranchId, Ctx.BranchIds), eq(Appointments.Id, AppointmentId), eq(Appointments.Status, "Booked")))
      .returning()
    if (!Appt) {
      const [Current] = await Tx.select({ Status: Appointments.Status }).from(Appointments)
        .where(and(eq(Appointments.TenantId, Ctx.TenantId), inArray(Appointments.BranchId, Ctx.BranchIds), eq(Appointments.Id, AppointmentId)))
      throw Current ? new AppError("APPOINTMENT_STATE", 409, { Status: Current.Status }) : new AppError("NOT_FOUND", 404)
    }
    const [Q] = await Tx.update(DoctorSessions).set({ NextQueueNo: sql`${DoctorSessions.NextQueueNo} + 1` })
      .where(and(eq(DoctorSessions.TenantId, Ctx.TenantId), eq(DoctorSessions.Id, Appt.DoctorSessionId))).returning({ No: DoctorSessions.NextQueueNo })
    await Tx.update(Appointments).set({ QueueNo: Q.No }).where(and(eq(Appointments.TenantId, Ctx.TenantId), eq(Appointments.Id, Appt.Id)))
    return { ...Appt, QueueNo: Q.No }
  })
}
```

`GetScopedPatient` and `ScopedSessionExists` apply the same tenant and branch scope, so another branch's session or patient is 404, never 409. Throwing after the counter increment rolls it back. A closed or cancelled session also yields `OVERBOOK_LIMIT` here; return `409 SESSION_CLOSED` instead when the owner wants the two told apart.

Other stacks: the same two conditional updates in one transaction; check affected rows.

## Verify

- [ ] `[M]` Two parallel bookings of one timed slot: one 201, one 409.
- [ ] `[M]` A receptionist of branch A gets 404 for a branch B doctor's session.
- [ ] `[S]` Ten parallel overbooks with limit 2 → exactly 2 rows, `OverbookUsed = 2`.
- [ ] `[S]` Twenty parallel check-ins in one session → queue numbers 1..20 with no gaps or duplicates.
- [ ] `[S]` No-show job run twice leaves the same rows and counts.
- [ ] `[A]` A patient over the no-show threshold is asked for a deposit online; staff booking still works.

## Pitfalls

- **Overbooks inside the exclusion constraint** → the permitted extra patient is rejected → exclude `IsOverbook` rows and cap them with the counter.
- **`MAX(QueueNo) + 1`** → duplicate numbers under parallel check-ins → counter on the session row.
- **Queue number per calendar date** → a night session restarts at 1 after midnight → number per session.
- **Patient identified by phone** → family members merged into one record → `PatientId`, phone is a search field.

## Related

`domains/booking/double-booking.md` · `domains/booking/availability.md` · `domains/booking/cancellations.md` · `domains/healthcare/doctor-schedules.md` · `domains/healthcare/visit-billing.md` · `backend/auth/scoped-access.md` · `backend/data/concurrency.md`
