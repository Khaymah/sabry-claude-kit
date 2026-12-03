# Timetables

- **Situation:** the school timetable (الجدول الدراسي), periods per day, a teacher or a room in two classes at once, a class group with two lessons in one period, changing the timetable mid-term, a substitute teacher for one day, holidays.
- **Skip when:** a single tutor's private lessons; that is booking (`domains/booking/availability.md`, `domains/booking/double-booking.md`).
- **Decision:** the timetable is effective-dated weekly entries `(Group, Weekday, Period) → (Subject, Teacher, Room)`, and the database rejects any teacher, room or group in two entries at the same weekday and period during overlapping validity; concrete dated sessions are materialised from it for the term, so a mid-term change closes old entries from a date and regenerates only future sessions. Periods, terms and conflict rules the owner or the school states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One timetable per term, entered by an admin, conflicts checked |
| Standard | Mid-term changes from a date, sessions for attendance, holidays, one-day substitutions |
| Advanced | Automatic timetable generation, teacher load limits, split groups (half the class in a lab) |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId`; a teacher, room or group from another tenant is 404.
- `Periods(Weekday, PeriodNo, StartLocal, EndLocal)` per school and term; entries reference a period, not free times, so overlap is equality on `(Weekday, PeriodNo)`.
- Three unique guards, each over `(TermId, Weekday, PeriodNo, …, validity)`: `TeacherId`, `RoomId`, `GroupId`. Without effective dates, plain unique indexes; with them, exclusion constraints on `daterange(ValidFrom, ValidTo, '[)')` (needs the `btree_gist` extension for the `=` columns; hand-written migration).
- A conflict is `409 TIMETABLE_CONFLICT` naming what clashes (teacher, room or group) and the other entry; never a 500 from `23505` or `23P01`.

### Standard — adds

- Changing the timetable from a date closes affected entries (`ValidTo = date`) and inserts new ones, in one transaction; past entries and the sessions already held stay.
- Sessions are materialised for the term from entries and `Periods`, minus school holidays (`Holidays(Date, Scope)`), with unique `(TenantId, EntryId, SessionDate)`; regeneration after a change deletes only future `Scheduled` sessions with no attendance and inserts the new ones with `ON CONFLICT ("TenantId", "EntryId", "SessionDate") DO NOTHING` (a named target, so no other unique violation is silently swallowed).
- A session with attendance already marked is never deleted by regeneration; it stays and is reported.
- One-day substitution changes `TeacherId` on that session only (`SubstituteFor` keeps the original); the transaction locks the substitute's teacher row (`FOR UPDATE`) before checking their sessions in that period on that date, so two substitutions for one teacher cannot both pass; a clash → `409 TIMETABLE_CONFLICT`.
- Holidays added mid-term cancel the matching future sessions (`Status = 'Cancelled'`), which attendance excludes (`domains/education/attendance.md`).
- Period times use the school zone (`Africa/Cairo`); session `StartsAt` is built per date from local time, so DST does not move a 08:00 lesson.

### Advanced — adds

- Teacher load: maximum periods per day and week as data, checked on save.
- Split groups: a `GroupPart` column joins the group guard, so part A and part B can sit in different rooms at the same period while the whole group cannot.
- Generation by a solver produces a draft timetable; publishing goes through the same constraints.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Teacher assigned to 2A and 3B on Sunday period 3 | Second save: 409 `TIMETABLE_CONFLICT` with `{ Kind: "Teacher", OtherEntryId }` |
| Room 12 given to two groups in the same period | 409 with `Kind: "Room"` |
| Group 2A gets Math and Science in the same period | 409 with `Kind: "Group"` |
| Change from 1 December: Math teacher replaced in 2A | Old entry `ValidTo = 2026-12-01`, new entry from then; sessions before 1 December keep the old teacher; future sessions regenerated |
| Change from a date in the past | 409 `EFFECTIVE_DATE_PAST` unless the admin has `Timetable.Backdate`; held sessions are never rewritten |
| New teacher already teaches another group in that period from 1 December | The exclusion constraint on validity ranges catches it: 409 |
| Substitute on 5 December who is free that period | Session's teacher changes for that date only; the weekly entry is unchanged |
| Holiday declared for 7 December after sessions exist | Those sessions become `Cancelled`; marked attendance on them is kept but excluded |
| Old timetable rows with overlaps (before constraints) | Migration lists conflicts for the admin; constraints added after they are fixed |
| Data at 100×: 120 groups × 40 periods, term of 90 days | Session generation is one set-based insert per term change; teacher day view reads `(TenantId, TeacherId, SessionDate)` |
| Admin posts another school's teacher or room id, or an extra `TenantId` field in the change | `404` for the foreign id; the extra field is rejected by the strict schema (`400`); nothing written |
| Twice / parallel: two admins edit the timetable for the same period at once | The constraint lets one commit; the other gets 409 with the clash; no `SELECT` pre-check decides |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function ReplaceEntry(Ctx: TCtx, EntryId: string, FromDate: string, Changes: TEntryChanges) {
  try {
    return await db.transaction(async (Tx) => {
      const [Old] = await Tx.select().from(TimetableEntries)
        .where(and(eq(TimetableEntries.TenantId, Ctx.TenantId), eq(TimetableEntries.Id, EntryId), lt(TimetableEntries.ValidFrom, FromDate), or(isNull(TimetableEntries.ValidTo), gt(TimetableEntries.ValidTo, FromDate))))
        .for("update")
      if (!Old) throw new AppError("NOT_FOUND", 404)
      await Tx.update(TimetableEntries).set({ ValidTo: FromDate }).where(and(eq(TimetableEntries.TenantId, Ctx.TenantId), eq(TimetableEntries.Id, Old.Id)))
      const [New] = await Tx.insert(TimetableEntries).values({ ...PickEntry(Old), ...Changes, ValidFrom: FromDate, ValidTo: Old.ValidTo }).returning()
      await Tx.delete(Sessions).where(and(
        eq(Sessions.TenantId, Ctx.TenantId), eq(Sessions.EntryId, Old.Id), gte(Sessions.SessionDate, FromDate),
        eq(Sessions.Status, "Scheduled"), notExists(Tx.select().from(Attendance).where(eq(Attendance.SessionId, Sessions.Id))),
      ))
      await GenerateSessions(Tx, New.Id, FromDate)
      return New
    })
  } catch (Err) {
    const C = (Err as { cause?: { constraint_name?: string; constraint?: string } }).cause
    if (PgCode(Err) === "23P01") throw new AppError("TIMETABLE_CONFLICT", 409, { Kind: ConflictKind(C?.constraint_name ?? C?.constraint ?? "") })
    throw Err
  }
}
```

`Changes` is parsed with a strict Zod schema that allows only `SubjectId`, `TeacherId` and `RoomId`; each id is loaded with the tenant filter before the transaction (foreign → `404`), so a body can never set `TenantId`, `TermId` or `GroupId`. `FromDate` must fall inside the term.

Constraint (hand-written migration), and the same for `RoomId` and `GroupId`:

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "TimetableEntries" ADD CONSTRAINT "TeacherNoClash" EXCLUDE USING gist (
  "TenantId" WITH =, "TermId" WITH =, "TeacherId" WITH =, "Weekday" WITH =, "PeriodNo" WITH =,
  daterange("ValidFrom", "ValidTo", '[)') WITH &&);
```

Other stacks: without exclusion constraints, lock the teacher, room and group rows in id order and check overlap in the same transaction.

## Verify

- [ ] `[M]` Two entries for one teacher in one period cannot both exist (database test, not only the form).
- [ ] `[S]` A change from a date leaves held sessions and their attendance untouched.
- [ ] `[S]` Regeneration twice produces the same sessions (unique `(TenantId, EntryId, SessionDate)`).
- [ ] `[S]` A holiday cancels that day's sessions.
- [ ] `[A]` A teacher over the weekly load limit cannot be assigned.

## Pitfalls

- **Conflict check by `SELECT` before insert** → two admins create a clash → constraint.
- **Editing entries in place mid-term** → past attendance shows the wrong teacher → close and insert.
- **Regenerating all sessions on any change** → held sessions and their attendance deleted → only future, unmarked ones.

## Related

`domains/education/attendance.md` · `domains/booking/recurring.md` · `domains/healthcare/doctor-schedules.md` · `backend/data/concurrency.md` · `backend/data/time-zones.md`
