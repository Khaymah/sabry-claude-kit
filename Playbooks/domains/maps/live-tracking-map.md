# Live fleet map and trip replay

- **Situation:** the dispatcher's screen with every driver, courier, bus or tracked vehicle moving on a map, "the map freezes with 3,000 drivers", markers jumping instead of moving, "is this driver really here or is that from an hour ago", a branch manager who must see only his branch's drivers, replaying yesterday's route for a customer complaint or a fuel dispute, the customer's "where is my order" map, "الخريطه مش بتتحرك", "عايز اشوف السواق كان فين امبارح".
- **Skip when:** collecting the positions on the phone (`mobile/background-location.md`) or from trackers (`domains/iot/telemetry-ingest.md`); enter and exit alerts (`domains/iot/gps-geofences.md`); the map component, clustering and viewport loading (`frontend/maps-ui.md`, `mobile/maps-mobile.md`); delivery status and the customer tracking link (`domains/logistics/tracking-status.md`).
- **Decision:** the live map reads only the one-row-per-driver `CurrentLocations` (never `LocationPoints`) for the visible box, filtered by tenant and the viewer's branch scope and capped at 500; positions are not pushed one by one but announced by one coalesced SSE hint per tenant every 3 s (`{ Type: "PositionsChanged", EntityId: TenantId, Version }`), after which the client refetches its box, animates markers between fixes and shows each fix's age (live under 30 s, delayed under 5 min, offline beyond). Replay reads `LocationPoints` for one driver and at most 24 hours per request, downsampled on the server to at most 2,000 real fixes, and every replay writes an audit row with the viewer and a reason, because location history is personal data with a retention limit. Intervals, caps and ages are defaults when the project has none; the tenant and scope filter, the result caps, the audit row and retention are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Up to ~100 vehicles, one dispatcher screen: poll the box every 15 s, ages shown, replay with audit |
| Standard | Hundreds to thousands of vehicles, several dispatchers and branches: SSE hints, animation, downsampled replay, scope per branch |
| Advanced | Tens of thousands of vehicles, server clusters at low zoom, replay with stops and speed, live ETA per active job |

## Rules

### Minimum — always, never cut

- `GET /fleet/positions?MinLat&MaxLat&MinLng&MaxLng`: the box is validated (ordered, at most 5° per side, `400 VALIDATION_FAILED` otherwise); the query joins `CurrentLocations` to the drivers table on `TenantId` and filters the viewer's scope (`backend/auth/scoped-access.md`); at most 500 rows with `Truncated: true` above that, and the client then asks for clusters or a closer zoom (`frontend/maps-ui.md`).
- The response carries `ServerNow` and each fix's `RecordedAt`; the client computes age against `ServerNow`, never the phone clock, and labels `Live` (< 30 s), `Delayed` (< 5 min) or `Offline`, greying or hiding offline markers.
- Only drivers on an active shift or job appear: `CurrentLocations` is written only during a declared task (`mobile/background-location.md`) and its row is deleted when the shift ends (or the query joins the open shift), so an off-shift driver's last position is shown to no one.
- Replay: `GET /fleet/replay?DriverId&From&To&Reason`; `To − From` at most 24 hours, `Reason` required; the driver is loaded through the same scope filter, so another tenant's or another branch's driver is `404 DRIVER_NOT_FOUND`; a `LocationHistoryViews (TenantId, ViewerId, SubjectId, FromAt, ToAt, Reason)` row is written before the points are returned (`backend/data/audit-log.md`).
- Replay ranges older than the retention period (default 30 days, `backend/data/data-retention.md`) return what is left with a "deleted per retention policy" note; no replay feature keeps its own copy of raw points.
- The customer's map is a different endpoint: only for their active order, only while it is out for delivery, position rounded to about 100 m and hidden after delivery (`domains/logistics/tracking-status.md`); it never uses the dispatcher endpoints.

### Standard — adds

- The ingest path calls `MarkPositionsDirty(TenantId)` after commit; a 3 s timer per instance publishes one `PositionsChanged` hint per dirty tenant through `PublishChange` with `Audience: "Dispatch"` (`backend/api/realtime-sse.md`), so 5,000 fixes a minute become at most one event per tenant per instance every 3 s; the client refetches its box at most once per 3 s and also every 30 s without a hint, so a lost hint costs one interval.
- The client animates each marker from its previous fix to the new one over the refresh interval and never extrapolates past the last fix; heading comes from the last two fixes when the device sends none.
- Replay downsampling: time buckets of `ceil(range / 2,000)` seconds, the first real fix of each bucket (`DISTINCT ON`), so the line keeps real points and stops stay where they were; the query uses the `(TenantId, UserId, RecordedAt)` index and only the partitions of the range.
- Replay and live access are separate permissions (`backend/auth/rbac.md`); drivers can see their own history.
- The driver list next to the map is the same response (name, age, status), so keyboard and screen-reader users get the same data (`frontend/maps-ui.md`).

### Advanced — adds

- Server clusters at low zoom (`ST_SnapToGrid` on a point column with a GiST index on `CurrentLocations`) instead of the 500 cap.
- Replay summary: stops (stationary over 5 minutes), distance and maximum speed computed from all points of the range, shown with the simplified line.
- Live ETA per active job from a routing service, refreshed at most once a minute per job (`domains/maps/geocoding-distance.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Driver's phone lost signal 8 minutes ago | Marker shown grey with "last seen 8 min ago"; never animated forward |
| Tracker uploads a 2-hour buffer of old fixes | `CurrentLocations` does not move backwards; replay shows the buffered path in place |
| Dispatcher zooms out over all of Egypt with 3,000 drivers in the tenant | 500 rows with `Truncated: true`; the client switches to clusters or asks for a closer zoom |
| Box `MinLat=0&MaxLat=30` or `MinLat > MaxLat` | `400 VALIDATION_FAILED`; nothing queried |
| Branch manager pans over another branch's area | Only his branch's drivers appear; the other branch's drivers are not in the response |
| Replay of 25 hours, or without a reason | `400 VALIDATION_FAILED`; no audit row, no points |
| User of tenant B replays tenant A's driver id | `404 DRIVER_NOT_FOUND`; no audit row |
| Manager replays a driver's route from 6 weeks ago (retention 30 days) | Empty with the retention note; trip summaries still shown |
| Customer opens the tracking link after delivery | No position; status only |
| Data at 100×: 5,000 drivers, 20 dispatchers, a fix every 30 s each | Each dispatcher refetch is one primary-key join over the tenant's `CurrentLocations` rows; hints at most one per tenant per instance every 3 s; replay of one driver's 24 h of 1 s fixes (86,400 rows) returns ≤ 2,000 points (1,964) in about 100 ms from one partition's index |
| Twice / parallel: four API instances each publish a hint for the same tenant in one 3 s window | The client's refetch throttle turns them into one request; responses are keyed by box, so an older response never overwrites a newer one |

## Example — Standard, Bun + Hono + Drizzle

```ts
Fleet.get("/fleet/positions", zValidator("query", Bbox, ValidationHook), async (c) => {
  const B = c.req.valid("query")
  const S = c.get("Scope")
  const Rows = await db.select({ DriverId: Drivers.Id, Name: Drivers.Name, Lat: CurrentLocations.Lat, Lng: CurrentLocations.Lng, RecordedAt: CurrentLocations.RecordedAt })
    .from(CurrentLocations).innerJoin(Drivers, and(eq(Drivers.Id, CurrentLocations.UserId), eq(Drivers.TenantId, CurrentLocations.TenantId)))
    .where(and(ScopeWhere(S), eq(CurrentLocations.TenantId, S.TenantId), gte(CurrentLocations.Lat, B.MinLat), lte(CurrentLocations.Lat, B.MaxLat), gte(CurrentLocations.Lng, B.MinLng), lte(CurrentLocations.Lng, B.MaxLng)))
    .limit(501)
  return c.json({ ServerNow: c.get("Now"), Truncated: Rows.length > 500, Items: Rows.slice(0, 500) })
})

export async function ReplayPoints(TenantId: string, DriverId: string, From: Date, To: Date, MaxPoints = 2_000) {
  const StepS = Math.max(1, Math.ceil((To.getTime() - From.getTime()) / 1000 / MaxPoints))
  return db.execute<{ Lat: number; Lng: number; At: string }>(sql`
    SELECT DISTINCT ON ("B") "Lat", "Lng", to_json("RecordedAt") #>> '{}' AS "At" FROM (
      SELECT "Lat", "Lng", "RecordedAt", floor(extract(epoch FROM "RecordedAt") / ${StepS})::bigint AS "B"
      FROM "LocationPoints"
      WHERE "TenantId" = ${TenantId} AND "UserId" = ${DriverId}
        AND "RecordedAt" >= ${From.toISOString()}::timestamptz AND "RecordedAt" < ${To.toISOString()}::timestamptz) P
    ORDER BY "B", "RecordedAt"`)
}

Fleet.get("/fleet/replay", zValidator("query", Replay, ValidationHook), async (c) => {
  const { DriverId, From, To, Reason } = c.req.valid("query")
  const S = c.get("Scope")
  const [Driver] = await db.select({ Id: Drivers.Id }).from(Drivers).where(and(ScopeWhere(S), eq(Drivers.Id, DriverId)))
  if (!Driver) throw new AppError("DRIVER_NOT_FOUND", 404)
  await db.insert(LocationHistoryViews).values({ TenantId: S.TenantId, ViewerId: c.get("UserId"), SubjectId: DriverId, FromAt: From, ToAt: To, Reason })
  return c.json({ Items: await ReplayPoints(S.TenantId, DriverId, From, To) })
})

const Dirty = new Set<string>()
export const MarkPositionsDirty = (TenantId: string) => { Dirty.add(TenantId) }

export async function FlushPositionHints(Now: Date) {
  const Tenants = [...Dirty]
  Dirty.clear()
  if (Tenants.length === 0) return
  await db.transaction(async (Tx) => {
    for (const TenantId of Tenants) await PublishChange(Tx, { TenantId, Type: "PositionsChanged", EntityId: TenantId, Version: Now.getTime(), Audience: "Dispatch" })
  })
}
```

Run on Postgres 16 with 5,000 drivers and `LocationPoints` partitioned by day: a box over all of them returned 500 rows with `Truncated: true`; a branch-scoped viewer got only his branch's drivers; a 30° box was rejected; 24 hours of one-second fixes came back as 1,964 points in about 100 ms using one partition's `(TenantId, UserId, RecordedAt)` index; out-of-scope and other-tenant drivers got `404` with no audit row; a 25-hour range was rejected. `Bbox` and `Replay` are zod schemas with the limits above; `ScopeWhere` is the scoped-access filter on the drivers table; `FlushPositionHints` runs from `setInterval(…, 3_000)` per instance.

Other stacks: Traccar or a fleet SaaS already gives a live map and replay; keep tenant scope, audit and retention in our API if we proxy it. Firebase or Supabase realtime pushing every position to every dispatcher works for tens of vehicles, not thousands.

## Verify

- [ ] `[M]` A viewer limited to one branch never receives another branch's driver in positions or replay.
- [ ] `[M]` Every replay request leaves one `LocationHistoryViews` row with a reason; a denied request leaves none.
- [ ] `[M]` A driver whose last fix is 10 minutes old is shown as offline, measured against `ServerNow`.
- [ ] `[S]` With 1,000 simulated drivers sending every 10 s, a dispatcher receives at most one hint per instance every 3 s and one refetch per 3 s.
- [ ] `[S]` A 24-hour replay returns at most 2,000 points and `EXPLAIN` shows one partition and the index.
- [ ] `[A]` Zoomed out over the whole country, the map shows clusters with counts, never 500 arbitrary drivers.

## Pitfalls

- **Pushing every position to every dispatcher** → thousands of messages a second and frozen browsers → one coalesced hint, refetch the box.
- **Reading `LocationPoints` for the live map** → a scan of millions of rows per refresh → the one-row-per-driver table.
- **Markers without age** → dispatchers send the job to a driver who left an hour ago → age from `ServerNow`, offline greyed.
- **Replay with no audit and no range limit** → anyone with the screen can follow a person for months → scope, reason, audit row, 24 h ranges, retention.

## Related

`mobile/background-location.md` · `frontend/maps-ui.md` · `backend/api/realtime-sse.md` · `backend/auth/scoped-access.md` · `domains/logistics/tracking-status.md` · `domains/iot/gps-geofences.md` · `security/personal-data.md` · `backend/data/audit-log.md`
