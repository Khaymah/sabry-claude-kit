# Field sales visits

- **Situation:** "المندوب لازم يعمل check-in من عند العميل", medical reps visiting doctors and pharmacies, FMCG reps visiting shops, a daily visit plan, check-in and check-out with GPS, photo of the shelf or the signed order, "the rep checked in from his house", visits logged offline in an area with no signal, the manager's map of today's visits.
- **Skip when:** technicians doing work orders (`domains/field-service/work-orders-dispatch.md`), delivery drivers (`domains/logistics/fleet-drivers.md`), or continuous tracking of a moving rep (`mobile/background-location.md`).
- **Decision:** a visit is a `Visits` row (planned, then started and completed) whose check-in and check-out each store the device's point, accuracy, device time and server receive time; the server computes the distance to the account's approved location with PostGIS and records flags (`OutOfRange`, `LowAccuracy`, `MockLocation`, `LateSync`, `ClockDrift`, `NoAccountLocation`) instead of rejecting by default, because GPS indoors is unreliable and managers judge patterns; offline check-ins sync idempotently by a client-generated `ClientVisitId`, a rep has at most one open visit (partial unique index), and an account's location is set from a visit only after a manager approves it. Radii, flags and codes are defaults when the project has none; the owner's rules win (some require rejection outside the radius). Tenant and scope filter, coordinate validation and idempotent sync are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Reps log visits with outcome; check-in records the point |
| Standard | Planned routes, distance flags, offline sync, photos, approved account locations, manager map, missed-visit report |
| Advanced | Thousands of reps, fraud scoring across visits, visit frequency targets per account class (doctor A visited twice a month), van-sales orders during the visit |

## Rules

### Minimum — always, never cut

- `Visits(TenantId, Id, AccountId, RepId, TeamId, PlannedDate, Status, ClientVisitId, CheckInPoint, CheckInAccuracyM, CheckInDeviceAt, CheckInReceivedAt, CheckInDistanceM, CheckOutPoint, CheckOutDeviceAt, CheckOutReceivedAt, Flags text[], Outcome, Notes)`; unique `(TenantId, RepId, ClientVisitId)`.
- Coordinates validated at the edge: latitude −90..90, longitude −180..180, inside the tenant's country box when the tenant is Egypt-only (about 21.7–31.7 N, 24.6–37.1 E), accuracy 0–5,000 m, device time within 7 days back and 5 minutes ahead of the server → else `400 VALIDATION_FAILED`.
- The rep is the session user; `RepId` in the body is ignored. The account must be in the rep's CRM scope (`domains/crm/territories-teams.md`); another team's or tenant's account → `404`.
- One open visit per rep: partial unique `(TenantId, RepId) WHERE "Status" = 'InProgress'` → a second check-in returns `409 VISIT_ALREADY_OPEN` with the open visit.
- Points are stored as `geography(Point, 4326)` and distances computed with `ST_Distance` on geography, in metres (`domains/maps/geocoding-distance.md`).

### Standard — adds

- Flags computed on the server: `OutOfRange` when distance minus accuracy exceeds the radius (default 200 m); `LowAccuracy` above 150 m; `MockLocation` when the device reports a mock provider; `LateSync` when received more than 2 h after device time; `ClockDrift` when device time is ahead of the server by more than 60 s (more than 5 minutes is rejected at the edge, `backend/reliability/clock-skew.md`); `NoAccountLocation` when the account has none approved.
- The visit's time on reports is the device time when no `ClockDrift` flag is set, else the receive time; both are kept.
- Account location: the first visit to an account without one proposes its check-in point as `PendingLocation`; it becomes `Location` only after a manager approves, and changing an approved location needs the same approval. A rep can never move the customer to where they are.
- Check-out requires an open visit (`409 VISIT_NOT_STARTED` otherwise), stores the same fields, and writes one activity on the account (`Type = 'visit'`, `OccurredAt` = check-in time, `Source = 'field-app'`, `ExternalId` = `ClientVisitId`) under the activities unique key (`domains/crm/activities-timeline.md`). Visits longer than 8 hours are closed by a job as `AutoClosed` and flagged.
- Photos are taken in the app camera, uploaded as private files with the visit id (`backend/files/uploads.md`), and viewed through signed URLs; gallery uploads are marked as such.
- Daily plan: `PlannedDate` per account and rep; a job after the tenant's day end marks planned visits with no check-in `Missed`; plan versus actual per rep per day in the tenant zone.
- The app queues check-ins offline with `ClientVisitId` and device time and uploads them in order when online (`mobile/offline-sync.md`); a retried upload returns the stored visit.
- Managers see the map of today's visits for their scope, queried by viewport with a hard `LIMIT` (`backend/data/geo-postgis.md`).

### Advanced — adds

- Visit frequency targets by account class (A: twice a month, B: monthly), with coverage reports per rep.
- Fraud signals across visits (same point for many accounts, impossible travel speed between consecutive check-ins) as a weekly review list, never automatic penalties.
- Orders taken during the visit as draft orders linked to it (`domains/commerce/cart-checkout.md` pattern).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Check-in 1.8 km from the clinic with 20 m accuracy | Stored with `OutOfRange` and the distance; the manager sees it; rejected with `422 VISIT_OUT_OF_RANGE` only when the tenant chose strict mode |
| Check-in inside a mall with accuracy 900 m | Stored with `LowAccuracy`; never `OutOfRange` from that alone |
| Device reports a mock location provider | `MockLocation` flag; the visit counts only after manager review if the tenant requires it |
| Latitude `0`, longitude `0`, or `lat` 95 | `400 VALIDATION_FAILED`; nothing stored (outside the Egypt box; a multi-country tenant still rejects exactly `0, 0` as a GPS failure) |
| Offline check-in at 10:00, uploaded at 17:30 | Stored with device time 10:00, `LateSync` flag; reports place it at 10:00 |
| Phone clock set to tomorrow | Device time more than 5 minutes ahead → `400 VALIDATION_FAILED`; 1–5 minutes ahead → stored with `ClockDrift`, reports use the receive time |
| Rep checks in at a second account while one visit is open | `409 VISIT_ALREADY_OPEN` with the open visit, so the app offers to check out first |
| First ever visit to a new pharmacy | Point saved as `PendingLocation`; flag `NoAccountLocation`; the manager approves or rejects the pin |
| Rep checks in at an account of another team, or another tenant's account id | `404` |
| Data at 100×: 5,000 reps, 30 visits each a day | 150k rows a day in one table (not partitioned: the `ClientVisitId` and open-visit unique keys would have to include the partition column), old rows archived by retention; indexes `(TenantId, RepId, PlannedDate)` and GiST `(TenantId, CheckInPoint)` with `btree_gist`; the manager map returns at most 500 points per viewport |
| Twice / parallel: the app re-sends the same check-in after a timeout | Unique `(TenantId, RepId, ClientVisitId)`: the second returns the stored visit; one activity |

## Example — Standard, Bun + Hono + Drizzle

```ts
const CheckInBody = z.object({
  ClientVisitId: z.string().uuid(),
  AccountId: z.string().uuid(),
  Lat: z.number().min(21.7).max(31.7),
  Lng: z.number().min(24.6).max(37.1),
  AccuracyM: z.number().min(0).max(5000),
  DeviceAt: z.coerce.date(),
  IsMock: z.boolean().default(false),
})

export async function CheckIn(Ctx: TCrmCtx, Input: unknown, Now: Date) {
  const B = CheckInBody.parse(Input)
  if (B.DeviceAt.getTime() > Now.getTime() + 5 * 60_000 || B.DeviceAt.getTime() < Now.getTime() - 7 * 86_400_000) {
    throw new AppError("VALIDATION_FAILED", 400, [{ Field: "DeviceAt", Code: "out_of_range" }])
  }
  return db.transaction(async (Tx) => {
    const [Account] = await Tx.select({ Id: Accounts.Id, TeamId: Accounts.TeamId, HasLocation: sql<boolean>`${Accounts.Location} IS NOT NULL` })
      .from(Accounts).where(and(eq(Accounts.Id, B.AccountId), InCrmScope(Accounts, Ctx.Scope)))
    if (!Account) throw new AppError("NOT_FOUND", 404)
    const Point = sql`ST_SetSRID(ST_MakePoint(${B.Lng}, ${B.Lat}), 4326)::geography`
    const Rows = await Tx.execute<{ Id: string; Status: string }>(sql`
      INSERT INTO "Visits" ("TenantId", "AccountId", "RepId", "TeamId", "PlannedDate", "Status", "ClientVisitId",
        "CheckInPoint", "CheckInAccuracyM", "CheckInDeviceAt", "CheckInReceivedAt", "CheckInDistanceM", "Flags")
      SELECT ${Ctx.TenantId}, A."Id", ${Ctx.UserId}, A."TeamId", (${B.DeviceAt.toISOString()}::timestamptz AT TIME ZONE ${Ctx.Zone})::date, 'InProgress', ${B.ClientVisitId},
        ${Point}, ${B.AccuracyM}, ${B.DeviceAt.toISOString()}::timestamptz, ${Now.toISOString()}::timestamptz, ST_Distance(A."Location", ${Point}),
        array_remove(ARRAY[
          CASE WHEN A."Location" IS NULL THEN 'NoAccountLocation' END,
          CASE WHEN ST_Distance(A."Location", ${Point}) - ${B.AccuracyM} > 200 THEN 'OutOfRange' END,
          CASE WHEN ${B.AccuracyM} > 150 THEN 'LowAccuracy' END,
          CASE WHEN ${B.IsMock} THEN 'MockLocation' END,
          CASE WHEN ${Now.toISOString()}::timestamptz - ${B.DeviceAt.toISOString()}::timestamptz > interval '2 hours' THEN 'LateSync' END,
          CASE WHEN ${B.DeviceAt.toISOString()}::timestamptz - ${Now.toISOString()}::timestamptz > interval '60 seconds' THEN 'ClockDrift' END
        ], NULL)
      FROM "Accounts" A WHERE A."TenantId" = ${Ctx.TenantId} AND A."Id" = ${Account.Id}
      ON CONFLICT ("TenantId", "RepId", "ClientVisitId") DO NOTHING
      RETURNING "Id", "Status"`)
    if (Rows[0]) return Rows[0]
    const [Existing] = await Tx.select({ Id: Visits.Id, Status: Visits.Status }).from(Visits)
      .where(and(eq(Visits.TenantId, Ctx.TenantId), eq(Visits.RepId, Ctx.UserId), eq(Visits.ClientVisitId, B.ClientVisitId)))
    return Existing
  })
}
```

The partial unique index on open visits raises `23505` on a second open visit; the error middleware reads the code with `PgCode` (`backend/data/advisory-locks.md`) and the constraint from `cause.constraint_name` (postgres.js) or `cause.constraint` (Bun SQL) and maps that constraint to `409 VISIT_ALREADY_OPEN`. When a `Planned` row exists for the rep, account and day, the same statement shape updates it (`WHERE "Status" = 'Planned'`) instead of inserting, so the plan is not marked `Missed`. Dates go into raw `sql` as ISO strings with `::timestamptz`; the driver rejects a JS `Date` there. `ON CONFLICT` names only the `ClientVisitId` key, so a retried request returns the stored visit while a different visit still hits the open-visit index. The box bounds in the schema are the Egypt-only setting; a multi-country tenant uses the plain −90..90 / −180..180 ranges.

## Verify

- [ ] `[M]` A check-in for another team's account returns `404`; `RepId` in the body is ignored.
- [ ] `[M]` Posting the same `ClientVisitId` three times creates one visit and one activity.
- [ ] `[S]` A check-in 1 km away is stored with `OutOfRange` and the distance in metres.
- [ ] `[S]` A rep cannot set a new account location without manager approval.
- [ ] `[A]` Two check-ins 40 km apart within 10 minutes appear on the weekly review list.

## Pitfalls

- **Rejecting every check-in outside 100 m** → reps cannot work in malls and hospitals and stop using the app → flag and review.
- **Account location taken from the rep's first check-in automatically** → fake visits from home become "in range" forever → manager approval.
- **Distance in `geometry` 4326** → results in degrees → `geography`, metres.
- **Server time as the visit time for offline check-ins** → visits appear at sync time → device time with drift checks.

## Related

`domains/maps/geocoding-distance.md` · `backend/data/geo-postgis.md` · `mobile/offline-sync.md` · `backend/reliability/clock-skew.md` · `domains/crm/activities-timeline.md` · `domains/crm/territories-teams.md`
