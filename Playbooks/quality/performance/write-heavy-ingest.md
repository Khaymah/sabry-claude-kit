# Write-heavy ingest

- **Situation:** GPS pings from drivers every few seconds, readings from devices or scales, a log or audit stream, call records from a PBX, "inserts are slowing the whole database", one `INSERT` per point from the mobile app, retries that duplicate points, a table with ten indexes receiving thousands of rows a second, "driver location updates are killing Postgres".
- **Skip when:** product analytics events with their own schema registry: `backend/reporting/event-tracking.md`. One-off loads of files: `backend/data/bulk-upsert-copy.md`. Partition layout and retention: `backend/data/partitioning-time-series.md`. Rollups for charts: `backend/reporting/time-series-rollups.md`.
- **Decision:** high-rate appends are batched before they reach the database (the client sends up to 500 points per request, the server writes each request with one multi-row `INSERT … ON CONFLICT DO NOTHING`), into an append-only, time-partitioned table with the fewest indexes the reads need, no triggers and no updates; duplicates are dropped by a client-generated point id inside a unique key that includes the partition time; "latest value" lives in a separate narrow row per device updated only forward; loss-tolerant streams may commit with `synchronous_commit = off`. Sizes and names are defaults when the project has none; identity from the device credential, edge validation of every point and the tenant on every row are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Up to ~50 rows/s: client batches, one insert per request, dedupe key, validated time |
| Standard | Hundreds to thousands of rows/s: partitioned append-only table, minimal indexes, latest-value table, per-device rate limits |
| Advanced | Sustained thousands of rows/s or more: `COPY` batches from a server-side buffer, `synchronous_commit = off` for loss-tolerant data, WAL and replica lag budgets, rollups for reads |

## Rules

### Minimum — always, never cut

- The device or driver identity and the tenant come from the credential (`backend/auth/api-keys.md`, `backend/auth/service-accounts.md`), never from the body.
- One request carries a batch (1–500 points); the server validates every point and writes them with one multi-row `INSERT` (`quality/performance/round-trips.md`). A request per point is the anti-pattern to remove first.
- Each point has a client id (`PointId` uuid or a per-device sequence); the unique key is `("TenantId", "DeviceId", "RecordedAt", "PointId")` so a partitioned table can enforce it, and inserts use `ON CONFLICT DO NOTHING`, so a retried batch is harmless.
- `RecordedAt` is validated per point: not after `now() + 5 min`, not older than the oldest partition that accepts writes (default 7 days); values outside are rejected per point and counted, so one bad clock cannot fail the batch on a missing partition.
- The ingest table is append-only: no `UPDATE`, no triggers, no foreign keys to busy tables (validate the device once per request instead).
- Body above the raw limit (256 KB) → `413`; more than 500 points or a body that is not a points array → `400 VALIDATION_FAILED` with `Details`; a single invalid point is dropped and counted in `Rejected`.

### Standard — adds

- Monthly or daily partitions by `RecordedAt` (`backend/data/partitioning-time-series.md`); retention drops partitions.
- Indexes: one B-tree that the main read needs (`("TenantId", "DeviceId", "RecordedAt")`) plus the unique key; BRIN on `RecordedAt` only for cross-device scans. Every extra index is a write on every row (`quality/performance/indexing-strategy.md`).
- Latest value per device in a narrow `DeviceLatest` row, updated once per request with the newest valid point and only forward (`WHERE "RecordedAt" < excluded."RecordedAt"`); its updated columns are not indexed, so updates stay HOT (`quality/performance/vacuum-bloat.md`).
- Per-device rate limit through `RateLimit` of `backend/reliability/rate-limit.md` (setting `RateLimit.Pings`, default 12 requests per 60 s window: one per 5 s on average, bursts inside the window) → `429 RATE_LIMITED` with `Retry-After`; the app slows its send interval.
- Reads for screens come from `DeviceLatest` or rollups, never from scanning raw points per page view.

### Advanced — adds

- Loss-tolerant streams (GPS breadcrumbs, telemetry): `SET LOCAL synchronous_commit = off` in the ingest transaction; a crash can lose the last fraction of a second of commits, never corrupt data. Never for money, orders or audit.
- Coalescing across requests: an in-process buffer flushed every second or every 5,000 rows with `COPY` (`backend/data/bulk-upsert-copy.md`), answered `202`; only for loss-tolerant data, flushed on `SIGTERM` (`quality/reliability/graceful-shutdown.md`).
- WAL volume and replica lag are tracked against a budget; rollups replace raw reads (`backend/reporting/time-series-rollups.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| The app goes offline for an hour and sends 720 points | Sent as two batches of at most 500; both accepted with `Accepted` counts |
| The same batch is retried after a timeout | `ON CONFLICT DO NOTHING` on the point key: `{ Accepted: 0, Duplicates: 500 }`, nothing doubled |
| A phone with a wrong clock sends `RecordedAt` in 2031 or from last year | Those points rejected and counted in `Rejected`; the rest of the batch stored; never a partition error that fails all 500 |
| Points arrive out of order | Stored as they come; `DeviceLatest` only moves forward, so an older point never replaces the current position |
| Attacker: a driver's token sends points with another `DeviceId` or `TenantId` in the body | Body ids are not read; points are stored under the token's device and tenant |
| Attacker: 5 MB body or 50,000 points | `413` past the raw body limit; above 500 points `400 VALIDATION_FAILED` with `Details` |
| Latitude 200, NaN or a speed of 3,000 km/h | Rejected per point by the schema (lat −90..90, lng −180..180, finite numbers) |
| A deploy restarts the server while an Advanced buffer holds 3,000 points | Flushed on `SIGTERM` before exit; on `SIGKILL` they are lost, which is the accepted trade for that stream only |
| Data at 100×: 20,000 drivers, one point every 5 s, sent in batches of 6 every 30 s (4,000 points/s) | About 670 inserts/s of 6 rows, two indexes per row, HOT updates on `DeviceLatest`; above the measured budget, Advanced `COPY` coalescing turns it into a few statements per second |
| Twice / parallel: two requests from one device in the same second | Both insert their points; the `DeviceLatest` upsert keeps the newer `RecordedAt`, whichever commits last |

## Example — Standard, Bun + Hono + Drizzle

```ts
const MaxPoints = 500
const Point = z.object({
  PointId: z.string().uuid(),
  RecordedAt: z.coerce.date(),
  Lat: z.number().finite().min(-90).max(90),
  Lng: z.number().finite().min(-180).max(180),
  SpeedKmh: z.number().finite().min(0).max(300).optional(),
})
const IngestBody = z.object({ Points: z.array(z.unknown()).min(1).max(MaxPoints) })

IngestRoutes.post("/pings", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json(ErrorBody("PAYLOAD_TOO_LARGE"), 413) }), DeviceAuth, RateLimit("Pings", (c) => `${c.get("Device").TenantId}:${c.get("Device").DeviceId}`),
  zValidator("json", IngestBody, ValidationHook), async (c) => {
    const { TenantId, DeviceId } = c.get("Device")
    const Now = Date.now()
    const Valid = c.req.valid("json").Points.map((P) => Point.safeParse(P)).filter((R) => R.success).map((R) => R.data)
      .filter((P) => P.RecordedAt.getTime() <= Now + 5 * 60_000 && P.RecordedAt.getTime() >= Now - 7 * 86_400_000)
    const Sent = c.req.valid("json").Points.length
    if (Valid.length === 0) return c.json({ Accepted: 0, Duplicates: 0, Rejected: Sent })
    const Inserted = await db.transaction(async (Tx) => {
      const Rows = await Tx.insert(Pings).values(Valid.map((P) => ({ TenantId, DeviceId, ...P })))
        .onConflictDoNothing().returning({ PointId: Pings.PointId })
      const Newest = Valid.reduce((A, B) => (B.RecordedAt > A.RecordedAt ? B : A))
      await Tx.insert(DeviceLatest).values({ TenantId, DeviceId, RecordedAt: Newest.RecordedAt, Lat: Newest.Lat, Lng: Newest.Lng })
        .onConflictDoUpdate({
          target: [DeviceLatest.TenantId, DeviceLatest.DeviceId],
          set: { RecordedAt: sql`excluded."RecordedAt"`, Lat: sql`excluded."Lat"`, Lng: sql`excluded."Lng"` },
          setWhere: sql`${DeviceLatest.RecordedAt} < excluded."RecordedAt"`,
        })
      return Rows.length
    })
    return c.json({ Accepted: Inserted, Duplicates: Valid.length - Inserted, Rejected: Sent - Valid.length })
  })
```

`DeviceAuth` resolves the device credential to `{ TenantId, DeviceId }` and rejects revoked devices with `401`. Points are parsed one by one so a bad point is counted in `Rejected` instead of failing the request. `Pings` is partitioned by `RecordedAt` with the unique key `("TenantId", "DeviceId", "RecordedAt", "PointId")` and one more index `("TenantId", "DeviceId", "RecordedAt")`. `DeviceLatest` has primary key `("TenantId", "DeviceId")` and `fillfactor = 85`. The insert and the forward-only upsert ran on PostgreSQL 16 against a partitioned `Pings`: a repeated point returned no row, and an older `RecordedAt` left `DeviceLatest` unchanged. `RateLimit("Pings", 0.2, 10)` stands for the project's limiter (`backend/reliability/rate-limit.md`) keyed by device: 0.2 requests/s sustained, burst 10.

Other stacks: Laravel `insertOrIgnore()` with chunks; Python `psycopg` `executemany` in pipeline mode or `copy()`; Flutter and React Native clients queue points locally and send batches.

## Verify

- [ ] `[M]` No ingest path inserts one row per request or per loop iteration.
- [ ] `[M]` Test: sending the same 500-point batch twice stores 500 rows; a batch with one point in 2031 stores 499 and reports `Rejected: 1`.
- [ ] `[M]` Test: a body `DeviceId` of another device is ignored; points land under the token's device.
- [ ] `[S]` `DeviceLatest` updates show as HOT in `pg_stat_user_tables.n_tup_hot_upd` (most of `n_tup_upd`).
- [ ] `[A]` Load test at 2× peak points/s keeps replica lag under its budget and API p95 within target.

## Pitfalls

- **One `INSERT` per point** → thousands of transactions per second and connection pressure → client batches, one statement per request.
- **Indexes "just in case" on the raw table** → every point writes them all → one read index plus the unique key.
- **Updating a status column on each raw row** → bloat and non-HOT updates on the biggest table → separate latest-value row.
- **`synchronous_commit = off` on the whole server** → recent orders can vanish after a crash → per transaction, loss-tolerant streams only.

## Related

`backend/data/partitioning-time-series.md` · `backend/reporting/time-series-rollups.md` · `backend/reporting/event-tracking.md` · `quality/performance/vacuum-bloat.md` · `quality/performance/round-trips.md` · `domains/logistics/fleet-drivers.md` · `backend/reliability/rate-limit.md`
