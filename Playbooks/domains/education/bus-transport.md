# School bus transport

- **Situation:** school buses (باص المدرسة، اشتراك الباص), routes and stops, the bus supervisor (مشرفة الباص) checking children on and off, "is the bus near?", parents told when their child boarded or arrived, a young child with nobody at the stop, a child left asleep on the bus, changing a student's route mid-year, bus fees.
- **Skip when:** the school does not run its own buses; a contractor runs them with no data shared back.
- **Decision:** each bus run is a `Trips` row per route, date and shift, and every child's boarding and drop-off is an idempotent `TripEvents` row recorded by the supervisor; a trip cannot be completed while any child who boarded has no drop-off or hand-back event, and young children are dropped only to an authorised adult or brought back to school. Guardians see only their own child's events and the bus position only while their child's trip is running. Age limits, notification rules, fees and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Route lists per bus, bus fee on the fee schedule, a printed list for the supervisor |
| Standard | Supervisor app with boarding and drop-off events, guardian notifications, "not riding today", authorised pickup adults, mid-year route changes |
| Advanced | Live bus location for guardians with arrival estimates, offline supervisor app, route planning from home locations |

## Rules

### Minimum — always, never cut

- Who sees a rider's transport data: the student, linked guardians (`domains/education/parent-portal.md`), the supervisor and driver of that trip while it runs, and staff with `Transport.Manage`. A supervisor sees only first name, photo, stop and authorised pickup adults of the children on their trip, never grades, fees or medical notes beyond what the school marks as needed on the bus. Another trip's or another school's id is `404`.
- Assignments are effective-dated: `StudentTransport(StudentId, RouteId, Shift, PickupStopId, DropStopId, ValidFrom, ValidTo)` with an exclusion constraint so a student has one route per shift on any date (`backend/data/effective-dating.md`, `btree_gist`).
- Route capacity: assigning locks the route row (`FOR UPDATE`) and counts assignments overlapping the new range; reaching `Capacity` → `409 BUS_FULL`.
- `TripEvents(Id, TripId, StudentId, Kind: Boarded | DroppedOff | NoShow | HandedBack, StopId, ClientAt, ReceivedAt, ByUserId, HandedToPersonId, Unlisted)` unique `(TenantId, TripId, StudentId, Kind)`; the client sends a UUID `Id`, so retries and offline syncs insert once.
- A trip moves to `Completed` only if every `Boarded` student has `DroppedOff` or `HandedBack`; otherwise `409 STUDENTS_STILL_ON_BUS` listing them. A trip still `Started` 30 minutes after its last stop's planned time alerts the transport manager.
- A child physically on the bus is always recorded: a student of the school who is not on the route's list is recorded with `Unlisted = true` and alerts the transport manager; a student id of another school is `404`.

### Standard — adds

- Authorised adults: `PickupPersons(StudentId, Name, Relation, PhoneE164, PhotoFileId)` maintained by guardians and verified by staff. For grades up to `UnaccompaniedFromGrade` (default Grade 4) a drop-off needs `HandedToPersonId`; if no authorised adult is at the stop, the child stays on the bus, the event is `HandedBack` at school, and guardians are called.
- "Not riding today": a guardian with the link marks the shift absent before the cutoff (default 30 minutes before the first planned stop); later marks are accepted but flagged to the supervisor in the app.
- Notifications to each guardian with `CanReceiveNotifications`, one per event: "<first name> boarded at 06:52" or "arrived at school at 07:31"; no location, no other children, no route details. A boarded notice older than 60 minutes when it is sent (late offline sync) is dropped; drop-off notices are always sent with the real time.
- Mid-year route change closes the old assignment and opens the new one from a date; the bus fee changes only by an adjustment line under the school's policy (`domains/education/fees-installments.md`), never by editing past lines.
- Supervisors see guardian phone numbers only for children on their running trip, or call through the app; after the trip they are hidden again.

### Advanced — adds

- Live location: tracked only while a trip is `Started` (`mobile/background-location.md`); a `TripPositions` table partitioned by day with 30-day retention and one latest-position row per trip; guardians receive it over `backend/api/realtime-sse.md` only for a trip their child is on today, and never after `Completed`.
- Arrival estimate per stop from the latest position and the stop order; shown as minutes, never the map of other stops' children.
- Offline supervisor app: events queued on the device with UUIDs and `ClientAt`, synced in order; the server keeps both times and the guardian notice uses `ClientAt`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Supervisor presses "end trip" while one boarded KG child has no drop-off | `409 STUDENTS_STILL_ON_BUS` with that student id; the bus is checked before the trip can close |
| KG2 child at the drop stop, no authorised adult there | No `DroppedOff`; the child returns to school, `HandedBack` recorded at the school, guardians called and notified |
| Boarding scanned twice (double tap, retry after timeout) | Unique `(TenantId, TripId, StudentId, Kind)` and the client UUID: one row, one guardian notice |
| Supervisor app syncs 40 minutes of offline events | Events inserted with their `ClientAt`; boarded notices older than 60 minutes dropped, drop-off notices sent with the real times |
| Guardian marks "not riding" at 06:20 after a 06:00 cutoff | Accepted and flagged on the supervisor's list as late notice; the bus does not wait at that stop |
| Route with capacity 30 and 30 assigned; admin assigns a 31st from next week | `409 BUS_FULL`, even if one rider leaves the week after; the count is over overlapping ranges |
| Guardian requests the bus position or events of a trip their child is not on, or another school's trip id | `404 NOT_FOUND`; nothing about the trip, its route or riders is returned |
| Student moves house in February | Old assignment `ValidTo = 2027-02-10`, new route from that date; January trip records unchanged; fee adjustment per policy |
| Data at 100×: 120 buses sending a position every 10 s and 3,000 guardians watching at 06:45 | 12 inserts/s into the day partition plus one latest-row update per trip; guardians get pushes from the latest row per trip over SSE, never one query per guardian per second |
| Twice / parallel: "end trip" and a late drop-off event arrive together | The event takes the trip row `FOR SHARE` and completion takes it `FOR UPDATE`, so completion either sees the drop-off or the event sees `Completed` and is refused with `409 INVALID_TRANSITION` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordTripEvent(Ctx: TCtx, TripId: string, E: { Id: string; StudentId: string; Kind: "Boarded" | "DroppedOff" | "NoShow" | "HandedBack"; ClientAt: Date; HandedToPersonId: string | null }) {
  return db.transaction(async (Tx) => {
    const [Trip] = await Tx.select({ RouteId: Trips.RouteId, TripDate: Trips.TripDate, Status: Trips.Status }).from(Trips)
      .where(and(eq(Trips.TenantId, Ctx.TenantId), eq(Trips.Id, TripId), eq(Trips.SupervisorUserId, Ctx.UserId))).for("share")
    if (!Trip) throw new AppError("NOT_FOUND", 404)
    if (Trip.Status !== "Started") throw new AppError("INVALID_TRANSITION", 409, { Status: Trip.Status })
    const [Student] = await Tx.select({ Id: Students.Id }).from(Students).where(and(eq(Students.TenantId, Ctx.TenantId), eq(Students.Id, E.StudentId)))
    if (!Student) throw new AppError("NOT_FOUND", 404)
    const [Rider] = await Tx.select({ Id: StudentTransport.Id }).from(StudentTransport)
      .where(and(eq(StudentTransport.TenantId, Ctx.TenantId), eq(StudentTransport.RouteId, Trip.RouteId), eq(StudentTransport.StudentId, E.StudentId),
        lte(StudentTransport.ValidFrom, Trip.TripDate), or(isNull(StudentTransport.ValidTo), gt(StudentTransport.ValidTo, Trip.TripDate))))
    const Inserted = await Tx.insert(TripEvents).values({
      Id: E.Id, TenantId: Ctx.TenantId, TripId, StudentId: E.StudentId, Kind: E.Kind, ClientAt: E.ClientAt,
      ReceivedAt: sql`now()`, ByUserId: Ctx.UserId, HandedToPersonId: E.HandedToPersonId, Unlisted: !Rider,
    }).onConflictDoNothing().returning({ Id: TripEvents.Id })
    if (!Inserted.length) return { Duplicate: true }
    await EnqueueMany(Tx, Ctx.TenantId, [
      ...(E.Kind === "NoShow" ? [] : [{ Name: "NotifyTripEvent", Data: { TripEventId: E.Id }, DedupeKey: `TripEvent:${E.Id}` }]),
      ...(Rider ? [] : [{ Name: "AlertUnlistedRider", Data: { TripEventId: E.Id }, DedupeKey: `Unlisted:${E.Id}` }]),
    ])
    return { Duplicate: false }
  })
}

export async function CompleteTrip(Ctx: TCtx, TripId: string) {
  return db.transaction(async (Tx) => {
    const [Trip] = await Tx.select({ Status: Trips.Status }).from(Trips)
      .where(and(eq(Trips.TenantId, Ctx.TenantId), eq(Trips.Id, TripId), eq(Trips.SupervisorUserId, Ctx.UserId))).for("update")
    if (!Trip) throw new AppError("NOT_FOUND", 404)
    if (Trip.Status !== "Started") throw new AppError("INVALID_TRANSITION", 409, { Status: Trip.Status })
    const OnBoard = await Tx.execute<{ StudentId: string }>(sql`
      SELECT B."StudentId" FROM "TripEvents" B
      WHERE B."TenantId" = ${Ctx.TenantId} AND B."TripId" = ${TripId} AND B."Kind" = 'Boarded'
        AND NOT EXISTS (SELECT 1 FROM "TripEvents" D WHERE D."TenantId" = B."TenantId" AND D."TripId" = B."TripId"
          AND D."StudentId" = B."StudentId" AND D."Kind" IN ('DroppedOff', 'HandedBack'))`)
    if (OnBoard.length) throw new AppError("STUDENTS_STILL_ON_BUS", 409, { StudentIds: OnBoard.map((R) => R.StudentId) })
    await Tx.update(Trips).set({ Status: "Completed", CompletedAt: sql`now()` }).where(and(eq(Trips.TenantId, Ctx.TenantId), eq(Trips.Id, TripId)))
  })
}
```

The handler that validates a `DroppedOff` for a young child requires `HandedToPersonId` to be one of that student's verified `PickupPersons` before calling this (`400 VALIDATION_FAILED` otherwise). Typechecked against drizzle-orm 0.45.

Other stacks: the same unique event key and the completion guard in one transaction; never a "completed" button that only changes a status.

## Verify

- [ ] `[M]` A trip with a boarded child and no drop-off cannot be completed.
- [ ] `[M]` A guardian of another child gets 404 for the trip's events and position.
- [ ] `[S]` A KG drop-off without a verified pickup adult is refused; `HandedBack` is the only way to close it.
- [ ] `[S]` Replaying the same offline batch twice creates no extra events or notices.
- [ ] `[A]` The position stream stops for guardians when the trip completes.

## Pitfalls

- **Trip status changed by a button with no rider check** → a child left asleep in a hot bus → the completion guard.
- **Refusing to record a child who is not on the list** → the bus carries a child the system does not know about → record as unlisted and alert.
- **Live location for every guardian of the school** → anyone can follow a bus of children → only guardians of riders, only while running.
- **Notification text with the stop and full name** → strangers learn where a child waits → first name and time only.

## Related

`domains/education/parent-portal.md` · `domains/education/fees-installments.md` · `backend/data/effective-dating.md` · `mobile/background-location.md` · `backend/api/realtime-sse.md` · `domains/restaurants/offline-pos.md` · `domains/messaging/notifications.md`
