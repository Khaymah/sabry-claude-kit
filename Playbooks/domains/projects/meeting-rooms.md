# Meeting room booking

- **Situation:** booking meeting rooms, the boardroom or shared desks in the office (حجز قاعة اجتماعات): two people booked the same room, a weekly meeting every Sunday, rooms booked and never used ("ghost meetings"), check-in on a tablet at the door, the boardroom needs the CEO office's approval, room capacity and equipment, private meeting titles, several branches in different time zones.
- **Skip when:** customers booking paid slots (`domains/booking/double-booking.md` and `domains/booking/availability.md` cover payments, holds and buffers); people's time on projects (`domains/projects/resource-planning.md`).
- **Decision:** room bookings are rows guarded by the same PostgreSQL exclusion constraint as `double-booking.md` on `(TenantId, RoomId, tstzrange(StartsAt, EndsAt, '[)'))` for `Confirmed` and `PendingApproval` rows, so the database rejects overlaps (`409 SLOT_TAKEN`); a recurring meeting is a series whose occurrences are separate rows inserted in one transaction after an overlap query that reports every conflicting date; rooms with a check-in device release a booking automatically when nobody checks in within 15 minutes of the start. Durations, horizons, grace minutes and codes are defaults when the project has none and the owner's office rules win; the constraint, the tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Rooms, one-off bookings without overlap, my bookings, cancel |
| Standard | Recurring series, capacity and equipment search, approval rooms, check-in and auto-release, private titles, booking limits |
| Advanced | Calendar sync with Outlook or Google, desk booking with floor maps, utilisation analytics, visitor links |

## Rules

### Minimum — always, never cut

- `RoomBookings(Id, TenantId, RoomId, OrganizerId, SeriesId, Title, IsPrivate, Attendees, StartsAt, EndsAt, Status, CheckedInAt, ReleasedAt, Version)` with `CREATE EXTENSION btree_gist` and `EXCLUDE USING gist ("TenantId" WITH =, "RoomId" WITH =, tstzrange("StartsAt", "EndsAt", '[)') WITH &&) WHERE ("Status" IN ('Confirmed', 'PendingApproval'))`; SQLSTATE `23P01` → `409 SLOT_TAKEN`.
- Times are entered in the room's branch zone and stored as instants (`backend/data/time-zones.md`); `EndsAt > StartsAt`, duration 15 minutes to 10 hours, start at most 90 days ahead and not in the past → else `400 VALIDATION_FAILED`.
- The room is loaded with `TenantId` and must be active; a room of another tenant or branch the user cannot book → `404 ROOM_NOT_FOUND`.
- `Attendees` ≤ room capacity → else `400 VALIDATION_FAILED` on `Attendees`.
- Only the organiser or a facilities admin edits or cancels; moving a booking is one `UPDATE` of the range, never cancel-then-insert (the constraint checks the new range).

### Standard — adds

- Series: `RoomBookingSeries(Id, TenantId, RoomId, OrganizerId, Rule, Until)` with at most 52 occurrences or 6 months; occurrences computed in the branch zone so 10:00 stays 10:00 across DST; one overlap query returns every conflicting date first → `409 SERIES_CONFLICTS { Dates }`, or with `SkipConflicts: true` the free dates are booked and the skipped ones returned; all inserts in one transaction, a race still ends in `23P01`.
- Edit "this occurrence" changes one row; "this and following" ends the series at that date and starts a new one; past occurrences never change.
- Rooms flagged `RequiresApproval` create `PendingApproval` bookings that hold the slot; approval by the room's approver role (`backend/workflows/approvals.md`); a booking still pending at its start time expires.
- Check-in: rooms with `RequiresCheckIn` show a QR or tablet button; a job releases `Confirmed` bookings with no `CheckedInAt` 15 minutes after `StartsAt` (`Status = 'Released'`), freeing the rest of the slot and notifying the organiser; three releases in 30 days suspend the organiser's recurring series for that room.
- Anti-hoarding: at most 20 future bookings per user (owner's value), counted under a lock on the user's row or by a guarded counter → `409 BOOKING_LIMIT_REACHED`.
- Private meetings show "Busy" and the organiser's name to non-attendees; title and attendees only to attendees and facilities admins.

### Advanced — adds

- Two-way sync with Outlook or Google room calendars as in `domains/booking/calendar-sync.md`; our constraint stays the source of truth.
- Visitors linked to a booking are pre-registered (`domains/projects/visitor-management.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two people book Room A 10:00–11:00 at the same second | One insert commits; the other waits for it, then gets `23P01` → `409 SLOT_TAKEN`; the UI then offers free rooms of the same size |
| 10:00–11:00 and 11:00–12:00 | Both allowed (`[)` ranges) |
| Weekly series of 20 Sundays, 3 dates already taken | `409 SERIES_CONFLICTS { Dates: [3 dates] }`; with `SkipConflicts`, 17 booked and the 3 returned |
| Weekly 10:00 series crossing the Cairo DST change | Every occurrence at 10:00 local; the stored UTC instant shifts by an hour |
| Nobody checks in by 10:15 for a 10:00 booking | `Released` at 10:15; the room shows free from then; organiser notified |
| Organiser checks in at 10:14 while the release job runs | Both guarded on `Status = 'Confirmed' AND "CheckedInAt" IS NULL`: one wins; a released booking cannot be checked into (`409 BOOKING_RELEASED`) |
| 14 attendees for a 10-person room | `400 VALIDATION_FAILED` on `Attendees` |
| Booking 11 hours, or 200 days ahead | `400 VALIDATION_FAILED` |
| Employee views another user's private meeting, or books another tenant's room id | "Busy" without title; foreign room → `404 ROOM_NOT_FOUND` |
| Data at 100×: 300 rooms, 2M bookings, the "free now" screen | The gist index of the constraint answers overlap queries; free rooms = rooms `NOT EXISTS` an overlapping active booking, one query; old bookings archived yearly |
| Twice / parallel: double tap on Book | `Idempotency-Key` returns the same booking; without it the second hits `23P01` against the first and gets 409 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function BookSeries(Ctx: TCtx, RoomId: string, Slots: { StartsAt: Date; EndsAt: Date }[], Meta: { Rule: string; Title: string; Attendees: number; SkipConflicts: boolean }) {
  if (Slots.length === 0 || Slots.length > 52) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Occurrences", Code: "out_of_range", Params: { Max: 52 } }])
  try {
    return await db.transaction(async (Tx) => {
      const [Room] = await Tx.select({ Capacity: Rooms.Capacity, RequiresApproval: Rooms.RequiresApproval }).from(Rooms)
        .where(and(eq(Rooms.TenantId, Ctx.TenantId), eq(Rooms.Id, RoomId), eq(Rooms.IsActive, true)))
      if (!Room) throw new AppError("ROOM_NOT_FOUND", 404)
      if (Meta.Attendees < 1 || Meta.Attendees > Room.Capacity) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Attendees", Code: "too_big", Params: { Max: Room.Capacity } }])
      const Values = sql.join(Slots.map((S) => sql`(${S.StartsAt.toISOString()}::timestamptz, ${S.EndsAt.toISOString()}::timestamptz)`), sql`, `)
      const Taken = await Tx.execute<{ StartsMs: string }>(sql`
        SELECT (extract(epoch FROM V."StartsAt") * 1000)::bigint::text AS "StartsMs" FROM (VALUES ${Values}) AS V("StartsAt", "EndsAt")
        WHERE EXISTS (SELECT 1 FROM "RoomBookings" B WHERE B."TenantId" = ${Ctx.TenantId} AND B."RoomId" = ${RoomId}
          AND B."Status" IN ('Confirmed', 'PendingApproval') AND tstzrange(B."StartsAt", B."EndsAt", '[)') && tstzrange(V."StartsAt", V."EndsAt", '[)'))`)
      const TakenSet = new Set(Taken.map((T) => Number(T.StartsMs)))
      if (TakenSet.size > 0 && Slots.length === 1) throw new AppError("SLOT_TAKEN", 409)
      if (TakenSet.size > 0 && !Meta.SkipConflicts) throw new AppError("SERIES_CONFLICTS", 409, { Dates: [...TakenSet].map((T) => new Date(T).toISOString()) })
      const Free = Slots.filter((S) => !TakenSet.has(S.StartsAt.getTime()))
      if (Free.length === 0) return { Booked: 0, Skipped: Slots.length }
      const [Series] = await Tx.insert(RoomBookingSeries).values({ TenantId: Ctx.TenantId, RoomId, OrganizerId: Ctx.UserId, Rule: Meta.Rule, Until: Slots[Slots.length - 1].EndsAt }).returning({ Id: RoomBookingSeries.Id })
      await Tx.insert(RoomBookings).values(Free.map((S) => ({
        TenantId: Ctx.TenantId, RoomId, OrganizerId: Ctx.UserId, SeriesId: Series.Id, Title: Meta.Title.slice(0, 200), Attendees: Meta.Attendees,
        StartsAt: S.StartsAt, EndsAt: S.EndsAt, Status: Room.RequiresApproval ? "PendingApproval" : "Confirmed",
      })))
      return { Booked: Free.length, Skipped: TakenSet.size }
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("SLOT_TAKEN", 409)
    throw Err
  }
}

export const ReleaseNoShows = (TenantId: string) => db.execute(sql`
  UPDATE "RoomBookings" B SET "Status" = 'Released', "ReleasedAt" = now()
  FROM "Rooms" R
  WHERE B."TenantId" = ${TenantId} AND R."TenantId" = B."TenantId" AND R."Id" = B."RoomId" AND R."RequiresCheckIn"
    AND B."Status" = 'Confirmed' AND B."CheckedInAt" IS NULL AND B."StartsAt" + interval '15 minutes' <= now() AND B."EndsAt" > now()
  RETURNING B."Id", B."OrganizerId"`)
```

`Slots` are computed on the server from the series rule in the branch zone, each validated for duration and horizon. Drizzle wraps driver errors, so `PgCode` (`backend/data/advisory-locks.md`) reads the SQLSTATE from `cause.code` (postgres.js, node-postgres); under Bun SQL it is on `cause.errno` while `cause.code` is `ERR_POSTGRES_SERVER_ERROR` (checked with Bun 1.4 and Drizzle 0.45), so a Bun SQL project's `PgCode` must read `errno` first. The raw error is never logged (its message holds the SQL and parameters). A one-off booking is a single slot and answers `SLOT_TAKEN` whether the pre-check or the constraint catches it. The pre-check reports every conflicting date at once; the exclusion constraint still decides under a race, and its `23P01` rolls the whole series back. Check-in is `UPDATE … SET "CheckedInAt" = now() WHERE … AND "Status" = 'Confirmed' AND "CheckedInAt" IS NULL`, and `ReleaseNoShows` matches only rows still in that state.

## Verify

- [ ] `[M]` 20 parallel bookings of one room and hour: one success, 19 × 409.
- [ ] `[M]` Back-to-back bookings both succeed.
- [ ] `[S]` A 20-week series with 3 conflicts reports all 3 dates in one response.
- [ ] `[S]` A no-show is released at start + 15 minutes, and a check-in racing the job leaves one consistent state.
- [ ] `[S]` Non-attendees never receive a private meeting's title.
- [ ] `[A]` A booking made in Outlook on a synced room cannot overlap one made in the app.

## Pitfalls

- **Overlap checked by a `SELECT` before insert** → double bookings under load → exclusion constraint.
- **Series stored as one row with a rule only** → cannot cancel or move one occurrence, overlaps unchecked → one row per occurrence.
- **No release of ghost meetings** → rooms look full but stand empty → check-in with auto-release.

## Related

`domains/booking/double-booking.md` · `domains/booking/recurring.md` · `domains/booking/calendar-sync.md` · `domains/projects/visitor-management.md` · `backend/data/time-zones.md` · `backend/workflows/approvals.md`
