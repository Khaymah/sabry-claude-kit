# GPS trackers and geofences

- **Situation:** GPS trackers in vehicles, containers, generators or on people (school buses, field teams, rented equipment) report positions; "notify me when the truck enters the depot or leaves the site", dwell time at a customer, a car parked at the edge of a zone generating dozens of enter/exit messages, a GPS jump of 2 km in a narrow street, after-hours movement, "who can see where the driver was last month".
- **Skip when:** our app on a driver's phone decides arrival at a delivery stop (`mobile/background-location.md`, `domains/logistics/tracking-status.md`); drawing and validating areas (`backend/data/geo-postgis.md`); a pin inside a delivery zone at checkout (`domains/restaurants/delivery-orders-zones.md`).
- **Decision:** geofences are `Geofences` rows with `Area geometry(MultiPolygon, 4326)` validated like `backend/data/geo-postgis.md` (a circle is stored as its geography buffer) plus an `ExitBufferM`; each batch of fixes is classified in one query (inside the area, inside the exit band, or outside it), and a per `(DeviceId, GeofenceId)` state moves `Outside ⇄ Inside` only after two consecutive accurate fixes on the far side of the band (hysteresis), using device time and ignoring fixes older than the last one processed; events (`Enter`, `Exit`, `Dwell`) are unique rows sent through the Outbox. Location history is personal data: raw fixes are kept only for the retention period (default 30 days), people are tracked only on duty, and every view of a person's history is audited. Buffers, counts, retention and codes are defaults when the project has none; hysteresis, the tenant filter, retention and the privacy rules are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few trackers and fences; enter/exit notifications |
| Standard | Hundreds of trackers, dwell, schedules (after-hours rules), retention jobs, people tracked |
| Advanced | Tens of thousands of trackers, thousands of fences per tenant, route corridors, anti-jamming and tamper signals |

## Rules

### Minimum — always, never cut

- Fixes arrive through the telemetry path (`domains/iot/telemetry-ingest.md`): identity from the device credential, idempotent by `(TenantId, DeviceId, RecordedAt)`, `Lat`/`Lng` range-checked, `(0, 0)` rejected; fixes with accuracy worse than 100 m (or HDOP above the model's limit) never change a geofence state.
- `Geofences (TenantId, Name, Area, ExitBufferM, Schedule, IsDeleted)`; `ExitBufferM` between 0 and 500 (default 50); area rules, vertex caps and the country box from `backend/data/geo-postgis.md`; `ST_Covers` decides "inside", so the border counts as inside.
- Hysteresis: `Enter` needs two consecutive fixes inside the area; `Exit` needs two consecutive fixes farther than `ExitBufferM` outside it; fixes in the band between reset the streak and change nothing. The event time is the first fix of the confirming streak.
- State per `(TenantId, DeviceId, GeofenceId)`: `State`, `Streak`, `StreakAt`, `EnteredAt`, `DwellSent`, `LastAt`, `Version`; written only on change with a `Version` guard; a fix with `RecordedAt <= LastAt` is history and is skipped.
- `GeofenceEvents (TenantId, DeviceId, GeofenceId, Kind, At)` unique `(TenantId, DeviceId, GeofenceId, Kind, At)`; notifications are Outbox jobs with `DedupeKey` from the event.
- Every geofence, state, event and history query filters `TenantId`; another tenant's geofence or device id is `404`.
- Raw fixes are personal data when they follow a person or a person's car (`security/personal-data.md`): retention by dropping daily or monthly partitions (default 30 days; `backend/data/partitioning-time-series.md`), events and trip summaries kept per the owner's policy; Egypt's data protection law and employee monitoring rules are confirmed with the owner's lawyer (`security/privacy-law-egypt.md`).

### Standard — adds

- Classification query per batch: the fixes as a `VALUES` list joined to `Geofences` by `"Area" && ST_Expand(point, 0.01)` (uses the GiST index on `("TenantId", "Area")`, which needs `CREATE EXTENSION btree_gist`), then `ST_DWithin("Area"::geography, point::geography, "ExitBufferM")` for metres; a geofence not returned for a fix is "outside", and states currently `Inside` are evaluated for every fix.
- Dwell: one `Dwell` event per visit when inside for `DwellSeconds`; a new visit starts only after a confirmed exit.
- Schedules: a fence rule can apply only in tenant-local hours (`backend/data/time-zones.md`), e.g. "moving out of the depot between 22:00 and 06:00" for theft alerts.
- People: tracking of employees runs only during their shift (tracker or app in duty mode); off-duty fixes from personal trackers are dropped at ingest, not stored and filtered later.
- History views (trip replay, last month's positions) need a permission and write an audit row with who, whose and which range (`backend/data/audit-log.md`); ranges at most 7 days per request.
- Geofence edits create a new version; current states are re-evaluated from the next fix, never rewritten backwards.

### Advanced — adds

- Large fence sets: fences above ~2,000 vertices are queried through `AreaPieces` (`backend/data/geo-postgis.md`); per-tenant fence caches in the evaluator for 10,000+ fences.
- Corridors: a route buffer as a fence with `Exit` meaning "off route".
- Tamper signals: GPS lost while ignition on, external power cut, jamming flags from the tracker raise their own alerts (`domains/iot/threshold-alerts.md` style states).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Truck parked 20–40 m around the depot's edge, fixes alternate inside and in the band | No events: band fixes reset the streak, never confirm |
| One fix jumps 2 km into a fence (multipath in a narrow street) and the next is back outside | Streak of one, reset: no `Enter` |
| Fix with 500 m accuracy inside the fence | Ignored for states; stored in history only if within the ingest accuracy limit |
| Tracker buffers 2 hours in a basement, then uploads in order | Fixes processed by `RecordedAt`; `Enter` and `Exit` get their real times; notification says when it happened |
| A batch older than the last processed fix arrives late | Stored as history; skipped for states (`RecordedAt <= LastAt`) |
| Fixes 10 minutes apart; the vehicle entered and left between two fixes | No event: nothing observed; for fences that matter, the tracker's interval is shortened near them |
| Fence edited (shrunk) while a device is inside | Next fixes are evaluated against the new area; an `Exit` happens only after two fixes beyond the new band |
| Manager asks for an employee's positions from 6 weeks ago (retention 30 days) | Empty result with "deleted per retention policy"; trip summaries still shown |
| User of tenant B requests tenant A's device history | `404 DEVICE_NOT_FOUND`; nothing logged as viewed |
| Data at 100×: 50,000 trackers every 10 s (5,000 fixes/s), 5,000 fences per tenant | One classification query per batch using the GiST index; states held in the evaluator and written only on transitions; raw fixes in daily partitions dropped after 30 days |
| Twice / parallel: the same batch delivered twice, or two consumers process consecutive batches | Fixes dedupe at ingest; event unique key; `Version` guard makes the second state save re-read and re-evaluate |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClassifyFixes(TenantId: string, Fixes: TFix[]) {
  const Rows = sql.join(Fixes.map((F, I) => sql`(${I}::int, ST_SetSRID(ST_MakePoint(${F.Lng}, ${F.Lat}), 4326))`), sql`, `)
  return db.execute<TZoneHit>(sql`
    SELECT P."Idx", G."Id" AS "GeofenceId", ST_Covers(G."Area", P."Pt") AS "Inside", true AS "Near"
    FROM (VALUES ${Rows}) AS P("Idx", "Pt")
    JOIN "Geofences" G ON G."TenantId" = ${TenantId} AND G."IsDeleted" = false
      AND G."Area" && ST_Expand(P."Pt", 0.01)
      AND ST_DWithin(G."Area"::geography, P."Pt"::geography, G."ExitBufferM")`)
}

export function Step(S: TFenceState, Fix: TFix, Hit: TZoneHit | undefined, DwellS: number): { Next: TFenceState; Events: TFenceEvent[] } {
  if (Fix.AccuracyM > 100 || (S.LastAt && Fix.At <= S.LastAt)) return { Next: S, Events: [] }
  const Zone = Hit?.Inside ? "In" : Hit?.Near ? "Band" : "Out"
  const Events: TFenceEvent[] = []
  let N: TFenceState = { ...S, LastAt: Fix.At }
  const Toward = S.State === "Outside" ? Zone === "In" : Zone === "Out"
  if (!Toward) N = { ...N, Streak: 0, StreakAt: null }
  else if (S.Streak + 1 < 2) N = { ...N, Streak: S.Streak + 1, StreakAt: S.StreakAt ?? Fix.At }
  else {
    const At = S.StreakAt ?? Fix.At
    Events.push({ Kind: S.State === "Outside" ? "Enter" : "Exit", At })
    N = { State: S.State === "Outside" ? "Inside" : "Outside", Streak: 0, StreakAt: null, EnteredAt: S.State === "Outside" ? At : null, DwellSent: false, LastAt: Fix.At }
  }
  if (N.State === "Inside" && N.EnteredAt && !N.DwellSent && Fix.At.getTime() - N.EnteredAt.getTime() >= DwellS * 1000) {
    Events.push({ Kind: "Dwell", At: Fix.At })
    N = { ...N, DwellSent: true }
  }
  return { Next: N, Events }
}
```

Run on Postgres 16 with PostGIS 3.4 against a 200 m depot circle and a 50 m band: a vehicle hovering between 180 and 230 m produced no event, the `Enter` came on the second fix inside, band fixes while inside changed nothing, `Dwell` fired after 10 minutes, `Exit` after two fixes beyond 250 m, a single 1 km jump into the fence gave no `Enter`, a 500 m-accuracy fix and a replayed older fix were ignored, and `EXPLAIN` showed an index scan on `("TenantId", "Area")`. `ST_Expand(…, 0.01)` is a degree box (about 1.1 km north–south, 0.96 km east–west in Cairo), wide enough for buffers up to 500 m. Fixes are sorted by `RecordedAt`, and `Step` runs per geofence over them; state saves use the `Version` guard of `domains/iot/threshold-alerts.md`.

Other stacks: Traccar ships geofences with similar enter/exit events but no band; add the streak rule on its events or keep evaluation in our service.

## Verify

- [ ] `[M]` A recorded path hovering at a fence edge for an hour yields zero events; a clean pass yields one `Enter` and one `Exit`.
- [ ] `[M]` Raw fixes older than the retention period are gone (partitions dropped) and the history endpoint says so.
- [ ] `[S]` Viewing a person's history writes an audit row; a user without the permission gets `404`.
- [ ] `[S]` `EXPLAIN` of the classification query uses the GiST index on `("TenantId", "Area")`.
- [ ] `[A]` 5,000 fixes/s with 5,000 fences per tenant keep evaluator lag under its target.

## Pitfalls

- **Enter and exit on one threshold** → a parked truck sends an event storm → band plus two-fix streak.
- **Evaluating fixes in arrival order** → buffered uploads produce exits before entries → device time, skip older than processed.
- **`ST_Distance` on 4326 geometry for the band** → buffers in degrees → geography for metres, `&&` for the index.
- **Keeping every fix forever "for analytics"** → a surveillance archive of people's movements → retention by partition, summaries only.

## Related

`backend/data/geo-postgis.md` · `domains/iot/telemetry-ingest.md` · `domains/iot/threshold-alerts.md` · `mobile/background-location.md` · `security/personal-data.md` · `security/privacy-law-egypt.md` · `backend/data/partitioning-time-series.md` · `domains/maps/live-tracking-map.md`
