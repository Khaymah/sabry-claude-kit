# Background location tracking

- **Situation:** tracking drivers, couriers or field reps while the app is in the background, "show the customer where the delivery is", arrival at pickup or drop-off, mileage per shift, "the app drains the battery", "tracking stops after a few minutes" on some phones.
- **Skip when:** the app needs the location only once while open (store locator, address pin): ask "while using" and don't track.
- **Decision:** track only during a declared task (an active shift or delivery), with distance-filtered OS location updates rather than timers, buffer points on the device and upload them in batches with a per-device sequence number; the server validates and stores points append-only with short retention, keeps a separate latest-position row that only moves forward in time, and shows customers a coarse position for their active order only.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Latest position of on-shift drivers for dispatchers, batched uploads |
| Standard | Customer live tracking, arrival detection, trip history, battery tuning, production |
| Advanced | Thousands of drivers, ETA, map matching, mock-location and fraud checks |

## Rules

### Minimum — always, never cut

- Start tracking from a visible user action (start shift) so "while using" permission is enough: Android runs a foreground service of type `location` (Android 14+: `FOREGROUND_SERVICE_LOCATION` declared); iOS uses the `location` background mode with `allowsBackgroundLocationUpdates`, showing the blue indicator.
- Ask for background ("Allow all the time" / "Always") only if tracking must start or resume while the app is not visible (geofences, relaunch after the app is killed), after an in-app explanation: Android 11+ sends the user to Settings for it and Google Play requires the background-location declaration; iOS needs `NSLocationAlwaysAndWhenInUseUsageDescription` as well as `NSLocationWhenInUseUsageDescription`. Data protection follows `security/personal-data.md` (Egypt's personal data protection law where it applies; confirm with the owner's lawyer).
- Tracking runs only while a shift or delivery is active, with the OS indicator visible (Android foreground service notification, iOS location indicator); it stops on shift end, logout, or when the server answers `409 SHIFT_ENDED`.
- Points are buffered locally and uploaded in batches (default every 30 s or 50 points); each point has `DeviceSeq`, and the server's unique `(DeviceId, DeviceSeq)` makes a resent batch a no-op.
- `TenantId`, `UserId` and `DeviceId` come from the session, never the body.
- Validation at the edge: latitude −90..90, longitude −180..180, not `(0, 0)`, accuracy ≤ 100 m for tracking (default), `RecordedAt` no more than 5 min in the future and no older than 24 h; a batch holds at most 500 points.
- Who sees a position: dispatchers of the same tenant and scope (`backend/auth/scoped-access.md`); a customer only for their own active order, rounded to ~100 m, and only until delivery; everyone else `404`.
- Raw points are deleted after the retention period (default 30 days, `backend/data/data-retention.md`); trip summaries (distance, duration) are kept.

### Standard — adds

- Battery: distance filter 25–50 m, balanced accuracy while driving, high accuracy only near pickup and drop-off, updates paused when the activity is "still"; no wake locks, no `setInterval` polling GPS.
- `LocationPoints` partitioned by day on `RecordedAt`, index `(TenantId, UserId, RecordedAt)`; old partitions dropped for retention. A unique constraint on a partitioned table must include the partition key, so the dedupe key is `(DeviceId, DeviceSeq, RecordedAt)`; a resent point carries the same `RecordedAt`, so it still dedupes.
- `CurrentLocations (TenantId, UserId)` upserted once per batch with `WHERE excluded."RecordedAt" > "CurrentLocations"."RecordedAt"`, so a late batch never moves the marker backwards.
- Dispatcher maps poll latest positions every 10–15 s (or SSE); positions are never pushed per point.
- Arrival is decided on the server: two consecutive accurate points inside the radius (hysteresis), then the idempotent `Arrived` event of `domains/logistics/tracking-status.md` (or `domains/commerce/order-state-machine.md` without our own drivers). This table is the only store of location pings; delivery events never hold them.
- Gaps (no point for 5 minutes on an active shift) are recorded and shown; on Android brands with aggressive battery savers (Xiaomi, Oppo, Huawei, common in Egypt) the app guides the driver to exempt it.
- Mock locations (Android `isMock`) and impossible speeds (over 200 km/h between points) are flagged and excluded from arrival and mileage.

### Advanced — adds

- Map matching and ETA from a routing service, computed server-side from the cleaned track.
- Per-driver anomaly reports (repeated mock flags, gaps at the same place).

## Edge cases

| Case | Expected behaviour |
|---|---|
| No network in a tunnel for 8 minutes | Points buffered and sent in order later; history uses `RecordedAt`; the map shows "last seen 8 min ago" |
| Same batch resent after a timeout | Unique `(DeviceId, DeviceSeq)` (plus `RecordedAt` once the table is partitioned; a resent point carries the same value): no duplicate points; response lists the highest stored sequence |
| Late batch older than the current position | Stored in history; `CurrentLocations` unchanged |
| Point with accuracy 1,500 m | Dropped from the batch (the rest of the batch is stored); counts as a gap if nothing better arrives |
| Device clock 2 hours ahead | Points over 5 min in the future rejected; the app is told to resync time |
| Shift ended by the dispatcher while the app still tracks | Upload returns `409 SHIFT_ENDED`; the app stops tracking and discards later points |
| Driver downgrades permission to "while using" | The app detects it, shows a banner, and the server records a gap |
| Customer asks for the driver's position after delivery, or a dispatcher of another tenant or branch asks at any time | `404` |
| Point at `(0, 0)` or with impossible speed | Rejected or flagged; never used for arrival |
| Old rows: points stored before retention existed | Deleted by the retention job in batches, partition by partition |
| Data at 100×: 5,000 drivers × a point every 30 s (≈14M rows a day, ~170 batch requests/s at a 30 s flush) | One multi-row insert and one `CurrentLocations` upsert per batch, device and shift checks served by primary-key and `(TenantId, UserId) WHERE EndedAt IS NULL` indexes, daily partitions dropped whole for retention; dispatcher maps read `CurrentLocations` (one row per driver), never `LocationPoints` |
| Attacker: driver posts a batch for another user's `DeviceId` | `LoadOwnDevice` finds no row for this user and tenant → `404`; nothing stored |
| Twice / parallel: two batches from one device arrive at once | Unique sequence prevents duplicates; the conditional upsert keeps the newest position whichever commits last |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PointSchema = z.object({
  DeviceSeq: z.number().int().nonnegative().safe(),
  RecordedAt: z.string().datetime({ offset: true }).transform((V) => new Date(V)),
  Lat: z.number().min(-90).max(90),
  Lng: z.number().min(-180).max(180),
  AccuracyM: z.number().nonnegative().max(100_000),
}).refine((P) => P.Lat !== 0 || P.Lng !== 0)

const BatchSchema = z.object({ DeviceId: z.string().uuid(), Points: z.array(PointSchema).min(1).max(500) })

App.post("/location/batch", RequireAuth, async (C) => {
  const User = C.get("User")
  const Now = C.get("Now")
  const Body = BatchSchema.parse(await C.req.json())
  const Device = await LoadOwnDevice(User, Body.DeviceId)
  if (!(await HasActiveShift(User.TenantId, User.Id))) throw new AppError("SHIFT_ENDED", 409)
  const Points = Body.Points.filter((P) => P.AccuracyM <= 100 && P.RecordedAt.getTime() <= Now.getTime() + 300_000 && P.RecordedAt.getTime() >= Now.getTime() - 86_400_000)
  if (Points.length) {
    await db.insert(LocationPoints).values(Points.map((P) => ({ ...P, TenantId: User.TenantId, UserId: User.Id, DeviceId: Device.Id, ReceivedAt: Now }))).onConflictDoNothing()
    const Last = Points.reduce((A, B) => (A.RecordedAt > B.RecordedAt ? A : B))
    await db.insert(CurrentLocations).values({ TenantId: User.TenantId, UserId: User.Id, Lat: Last.Lat, Lng: Last.Lng, RecordedAt: Last.RecordedAt })
      .onConflictDoUpdate({
        target: [CurrentLocations.TenantId, CurrentLocations.UserId],
        set: { Lat: sql`excluded."Lat"`, Lng: sql`excluded."Lng"`, RecordedAt: sql`excluded."RecordedAt"` },
        setWhere: sql`excluded."RecordedAt" > ${CurrentLocations.RecordedAt}`,
      })
  }
  return C.json({ Data: { Accepted: Points.length, LastSeq: Math.max(...Body.Points.map((P) => P.DeviceSeq)) } })
})
```

`LoadOwnDevice` returns `404` unless the device belongs to the session's user and tenant. The customer endpoint rounds `Lat`/`Lng` to 3 decimals (~100 m) and checks the order is theirs and active.

Other stacks: `react-native-background-geolocation` or `expo-location` with `startLocationUpdatesAsync` on the device; PostGIS when queries need distances or polygons.

## Verify

- [ ] `[M]` Resending a batch stores no duplicate points.
- [ ] `[M]` After the shift ends, uploads return `409` and the app stops tracking.
- [ ] `[M]` A customer gets `404` for another order's driver and after delivery.
- [ ] `[S]` A late batch does not move the dispatcher's marker backwards.
- [ ] `[S]` One hour of driving uses an acceptable battery share on a mid-range Android phone (measure, record the number).
- [ ] `[A]` Mock-location points are flagged and excluded from mileage.

## Pitfalls

- **GPS polled on a timer** → battery drain and OS kills → distance-filtered OS updates.
- **One request per point** → thousands of requests per driver per day → batches.
- **Latest position = last row received** → marker jumps back after a tunnel → conditional upsert on `RecordedAt`.
- **Exact customer-facing coordinates after delivery** → the driver's home tracked → coarse, active order only.

## Related

`backend/auth/scoped-access.md` · `backend/data/data-retention.md` · `security/personal-data.md` · `domains/logistics/tracking-status.md` · `domains/commerce/order-state-machine.md` · `quality/performance/round-trips.md`
