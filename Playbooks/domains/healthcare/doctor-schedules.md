# Doctor schedules

- **Situation:** a doctor's weekly hours (مواعيد الدكتور), the same doctor in several branches on different days, clinic rooms per branch, vacations (اجازة), a cancelled clinic day, extra sessions, Ramadan hours, "the doctor changed his days starting next month".
- **Skip when:** a single doctor with fixed hours and no branches; `domains/booking/availability.md` alone covers it.
- **Decision:** a schedule is effective-dated weekly rules per `(Doctor, Branch, Room)` in local time, plus dated exceptions (leave, cancelled day, extra session); the database rejects a doctor or a room in two places at once, and leave over existing appointments never cancels them silently but lists them for action. Fields, statuses and the overlap policy the owner stated or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, weekly hours and day-off exceptions |
| Standard | Several branches or rooms, effective-dated changes, leave with affected appointments |
| Advanced | Substitute doctors, travel buffer between branches, approval workflow for leave |

## Rules

### Minimum — always, never cut

- Slot computation from rules minus exceptions minus bookings lives in `domains/booking/availability.md`; repeating series in `domains/booking/recurring.md`. This file adds how clinic schedules are stored and changed.
- `ScheduleRules(TenantId, DoctorId, BranchId, RoomId, Weekday, StartMinute int, EndMinute int, ValidFrom date, ValidTo date null, SlotMinutes)`. A change of hours from a date closes the old rule (`ValidTo`) and inserts a new one; rules are never edited in place once appointments were booked under them.
- `StartMinute`/`EndMinute` are minutes after local midnight (0–1440, `CHECK ("StartMinute" < "EndMinute")`). A rule that crosses midnight is two rows on two weekdays.
- Leave and cancelled days are `ScheduleExceptions(DoctorId, Kind, FromAt, ToAt, Reason)` in `timestamptz`, entered as local dates and converted with the branch zone (`Africa/Cairo` default).
- Every write checks the doctor and room belong to the caller's tenant and branch scope (`backend/auth/scoped-access.md`); out of scope → 404. Leave and exception input: `FromDate <= ToDate`, at most 365 days, `Reason` at most 500 characters; else 400.

### Standard — adds

- No doctor in two rooms or branches at once: an exclusion constraint on `(DoctorId, Weekday, int4range(StartMinute, EndMinute, '[)'), daterange(ValidFrom, ValidTo, '[)'))` with `&&` on the ranges (needs `btree_gist` for the `=` columns, hand-written migration). The same for `RoomId`, so two doctors cannot hold one room.
- Materialise `DoctorSessions` (one row per doctor, branch and session date) for a rolling horizon (default 60 days) by a job; sessions carry the counters used in `domains/healthcare/clinic-appointments.md`.
- Adding leave in one transaction: insert the exception, mark the covered sessions `Cancelled`, and return the list of `Booked` appointments inside the range. They become `NeedsReschedule`; patients are notified by an enqueued job; nothing is cancelled without an explicit staff action.
- New bookings inside leave are rejected by the booking write (it checks the session is `Open`), not only hidden in the UI.
- A rule change effective from a date with future appointments outside the new hours keeps those appointments and flags them, like leave.
- Ramadan or summer hours are a rule set with `ValidFrom` / `ValidTo`, not edits to the normal rules.

### Advanced — adds

- Substitute: an exception of `Kind = 'Substitute'` moves sessions to another doctor; appointments move only after the patient accepts or staff confirms.
- Travel buffer between branches (owner's value) is added to the rule ranges before the exclusion check.
- Leave needs approval; pending leave blocks new online bookings but does not touch existing ones.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Doctor on Sunday 17:00–21:00 at Nasr City and 20:00–23:00 at Maadi | Insert of the second rule fails with `23P01` → `409 SCHEDULE_OVERLAP` naming the conflicting branch |
| Two doctors assigned the same room Monday 10:00–14:00 | The room constraint rejects the second: 409 |
| Hours change "from 1 March" with 12 booked appointments after that outside the new hours | Old rule gets `ValidTo = 2026-03-01`, new rule inserted; the 12 are returned and flagged `NeedsReschedule`, not cancelled |
| Leave 10–14 August added when 37 appointments exist | Sessions cancelled, 37 flagged and listed, one notification job per patient with a unique key; booking those days now returns 409 |
| Leave entered as "until 14 August" | `ToAt` is the start of 15 August Cairo time, so the 14th is fully covered |
| Rule 22:00–02:00 Thursday | Stored as Thursday 22:00–24:00 and Friday 00:00–02:00; both rows share the overlap checks |
| Egypt DST change during a rule's validity | Sessions are built per date by converting local date + `StartMinute` with the branch zone, so a 17:00 clinic stays 17:00 local |
| Old rules overlapping before the constraint existed | Migration lists the conflicts for the owner; the constraint is added after they are resolved |
| Doctor deactivated | Future sessions cancelled through the same leave flow; appointments flagged, never deleted |
| Data at 100×: 500 doctors, 60-day horizon | Session job inserts in batches with a unique index on `("TenantId", "DoctorId", "StartsAt")` and `ON CONFLICT DO NOTHING`; index `(TenantId, BranchId, StartsAt)` for day views |
| Receptionist of branch A adds leave for a branch B doctor, or another tenant's doctor id | `404`; `GetScopedDoctor` applies tenant and branch scope before any write, no session touched |
| Twice / parallel: leave added while a patient books into that day | Leave's `UPDATE` locks the affected session rows; the booking reads its session `FOR SHARE` and requires `Status = 'Open'`, so the booking either commits first and is flagged `NeedsReschedule`, or waits and then fails with `409 SESSION_CLOSED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AddLeave(Ctx: TCtx, Input: TLeaveInput) {
  return db.transaction(async (Tx) => {
    const Doctor = await GetScopedDoctor(Tx, Ctx, Input.DoctorId)
    const FromAt = LocalDateStart(Input.FromDate, Doctor.Zone)
    const ToAt = LocalDateStart(AddDays(Input.ToDate, 1), Doctor.Zone)
    await Tx.insert(ScheduleExceptions).values({ TenantId: Ctx.TenantId, DoctorId: Doctor.Id, Kind: "Leave", FromAt, ToAt, Reason: Input.Reason, CreatedBy: Ctx.UserId })
    const Sessions = await Tx.update(DoctorSessions).set({ Status: "Cancelled" })
      .where(and(eq(DoctorSessions.TenantId, Ctx.TenantId), eq(DoctorSessions.DoctorId, Doctor.Id), eq(DoctorSessions.Status, "Open"), gte(DoctorSessions.StartsAt, FromAt), lt(DoctorSessions.StartsAt, ToAt)))
      .returning({ Id: DoctorSessions.Id })
    if (!Sessions.length) return { Affected: [] }
    const Affected = await Tx.update(Appointments).set({ Status: "NeedsReschedule" })
      .where(and(eq(Appointments.TenantId, Ctx.TenantId), inArray(Appointments.DoctorSessionId, Sessions.map((S) => S.Id)), eq(Appointments.Status, "Booked")))
      .returning({ Id: Appointments.Id, PatientId: Appointments.PatientId })
    await EnqueueMany(Tx, Ctx.TenantId, Affected.map((A) => ({ Name: "NotifyReschedule", Data: { AppointmentId: A.Id }, SingletonKey: `Resched:${A.Id}` })))
    return { Affected }
  })
}
```

`EnqueueMany` writes outbox rows in `Tx`, so a rolled-back leave sends nothing; the `SingletonKey` dedupes only on a queue created with a non-`standard` policy (`backend/reliability/background-jobs.md`).

The overlap constraints (hand-written migration):

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "ScheduleRules" ADD CONSTRAINT "DoctorNoOverlap" EXCLUDE USING gist (
  "TenantId" WITH =, "DoctorId" WITH =, "Weekday" WITH =,
  int4range("StartMinute", "EndMinute", '[)') WITH &&, daterange("ValidFrom", "ValidTo", '[)') WITH &&);
ALTER TABLE "ScheduleRules" ADD CONSTRAINT "RoomNoOverlap" EXCLUDE USING gist (
  "TenantId" WITH =, "RoomId" WITH =, "Weekday" WITH =,
  int4range("StartMinute", "EndMinute", '[)') WITH &&, daterange("ValidFrom", "ValidTo", '[)') WITH &&);
```

Other stacks: without exclusion constraints, lock the doctor row, check overlapping rules, insert, in one transaction.

## Verify

- [ ] `[M]` A slot inside a leave range is not offered and booking it directly returns 409.
- [ ] `[S]` Overlapping rules for one doctor in two branches are rejected by the database, not only the form.
- [ ] `[S]` Adding leave over booked days flags every appointment and cancels none.
- [ ] `[S]` Changing hours from a future date leaves past and current-week sessions unchanged.
- [ ] `[A]` A substitute session moves appointments only after confirmation.

## Pitfalls

- **Editing the weekly rule in place** → past reports and booked sessions change meaning → close with `ValidTo`, insert a new rule.
- **Leave that deletes appointments** → patients arrive to a closed clinic with no record → flag and notify.
- **Overlap checked only per branch** → the doctor is booked in two branches at 18:00 → constraint per doctor across branches.
- **Leave end as a timestamp at 00:00 of the last day** → the last day stays bookable → end at the next local midnight.

## Related

`domains/booking/availability.md` · `domains/booking/recurring.md` · `domains/healthcare/clinic-appointments.md` · `backend/data/time-zones.md` · `backend/reliability/background-jobs.md` · `backend/auth/scoped-access.md`
