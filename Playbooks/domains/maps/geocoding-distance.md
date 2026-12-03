# Geocoding, nearest and distance

- **Situation:** turning addresses into map points, "nearest branch", "drivers within 3 km", distance or travel time for delivery fees, a map pin on checkout, service-area checks; "the address landed in the wrong city", "nearest search is slow", "lat and lng are swapped", Google Maps bill too high.
- **Skip when:** pricing rules by area (`domains/logistics/zones-pricing.md`), live driver tracking from the phone (`mobile/background-location.md`), or governorate and city pickers with no map (`domains/egypt/addresses-governorates.md`).
- **Decision:** store points as PostGIS `geography(Point, 4326)` with a GiST index that leads with `TenantId` (via `btree_gist`); the customer's map pin is the source of truth and geocoded text is a hint with a `Precision`; geocoding runs in a background job behind a provider adapter with a cache keyed by the normalised address; "nearest" is `ST_DWithin` plus `ORDER BY <->` plus `LIMIT`, and straight-line distance is only for filtering, while anything priced or promised uses the routing API's road distance once per quote and stores it. Radii, limits and codes are defaults when the project has none; the owner's provider and existing code win. Tenant filter, coordinate validation at the edge and server-only API keys stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few hundred places, a pin on a map, "nearest" over a small list |
| Standard | Branches or drivers per tenant, geocoding addresses, service areas, distance-based quotes |
| Advanced | 100k+ points, live positions every few seconds, routing matrices, provider failover and cost caps |

## Rules

### Minimum — always, never cut

- Validate at the edge: latitude in [−90, 90], longitude in [−180, 180], finite numbers, rounded to 6 decimals (about 11 cm) before storage; anything else → `400 VALIDATION_FAILED` with `Details` naming `Lat` or `Lng`.
- PostGIS takes `ST_MakePoint(lng, lat)`: longitude first. Name parameters `Lat`/`Lng`, never `X`/`Y` or positional pairs from the client.
- Coordinates are passed as query parameters, never concatenated into SQL or WKT strings.
- Server-side provider keys live in secrets and never reach the client, logs or error messages; browser keys are a separate key restricted by referrer or app id.
- Every spatial query carries the tenant filter like any other query.

### Standard — adds

- When addresses already store `Latitude`/`Longitude numeric(9,6)` (`domains/egypt/addresses-governorates.md`), those stay the record and the `geography` column is written from them in the same statement. Use `geography` (metres, correct over any distance), not `geometry` in 4326, whose distances are in degrees.
- `CREATE EXTENSION postgis; CREATE EXTENSION btree_gist;` then `CREATE INDEX … USING gist ("TenantId", "Location")`, so tenant and space are one index scan.
- Service area: a polygon per tenant or zone; a pin outside it → `409 OUT_OF_SERVICE_AREA` at quote time (the same code as `domains/logistics/zones-pricing.md`), before any order exists.
- Geocoding is a job (`backend/reliability/background-jobs.md`) with timeouts and backoff (`backend/reliability/outbound-calls.md`); the request saves the address and the pin and never waits on the provider.
- Cache `GeocodeCache(AddressHash, Lat, Lng, Precision, Provider, FetchedAt)` keyed by `sha256` of the address folded with `NameKeyV2` (`domains/egypt/arabic-text-search.md`) plus governorate and city ids (no tenant data in the row); respect the provider's terms on how long results may be stored.
- Cost cap: a per-tenant daily call counter (default 1,000 geocodes, 500 route quotes) claimed with a conditional `UPDATE … WHERE "Used" < "Cap" RETURNING` before each provider call; past the cap, geocoding falls back to the pin and quotes to the zone price.
- `Precision` (`Rooftop`, `Street`, `Area`, `City`) is stored; delivery and pricing require a pin or `Street` or better; Egyptian addresses with only a landmark ask the user to drop a pin.
- A delivery quote calls the routing API once, stores `RoadDistanceM`, `DurationS` and `QuotedAt` on the quote, and the order uses the stored values.
- Nearest queries always have a radius and a `LIMIT` (default 20, max 100).

### Advanced — adds

- Live driver positions: one `DriverLocations` row per driver upserted (`ON CONFLICT ("TenantId", "DriverId") DO UPDATE`), history, if needed, to a monthly-partitioned table written in batches.
- Distance matrices (many drivers × one pickup) go through the provider's matrix endpoint in batches, after a straight-line prefilter to the nearest 25.
- Monthly provider spend per tenant is metered in money and alerts at 80% of the owner's budget.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client sends `{ Lat: 31.24, Lng: 30.04 }` for a Cairo pin (true `30.04, 31.24`, swapped) | Passes range validation but lands on Alexandria's eastern edge near Abu Qir, ~176 km away and outside the Cairo service area → `409 OUT_OF_SERVICE_AREA`; never silently swapped |
| `Lat: 95`, `Lng: "abc"`, `NaN` | `400 VALIDATION_FAILED` with `Details` for `Lat` / `Lng`; nothing queried |
| Address geocodes only to the Giza governorate centroid | Stored with `Precision = 'City'`; checkout asks for a pin; no delivery fee is computed from the centroid |
| Provider times out during checkout | The order keeps the user's pin; the geocode job retries later; checkout is not blocked |
| The same address geocoded 10,000 times a day, or a script submitting 50k new addresses | One provider call per normalised address per cache lifetime; past the tenant's 1,000/day cap new addresses keep the pin only and no call is made |
| Branch across the Nile is 2 km straight-line, 9 km by road | Filtering uses straight-line; the quoted fee and ETA use the stored road distance |
| Nearest-branch query with a tenant A token | Only tenant A branches; the composite GiST index filters tenant and distance together |
| API error message from the provider contains the key in the URL | The adapter strips query strings before logging; the client sees `502 GEOCODER_UNAVAILABLE` only |
| `Limit=10000` or a radius of 5,000 km on the nearest endpoint | `400 VALIDATION_FAILED` from the schema (`Limit` ≤ 100, `RadiusM` ≤ 50,000 by default); nothing queried |
| Data at 100×: 50k branches, 2,000 nearest queries/s | `ST_DWithin` + `<->` + `LIMIT 20` on the `("TenantId", "Location")` GiST index: a few ms each, no full scan |
| Data at 100×: 5,000 drivers sending positions every 10 s | 500 upserts/s on a one-row-per-driver table; no history row per ping in the hot table |
| Twice / parallel: two jobs geocode the same new address at once | Both may call the provider once; `INSERT … ON CONFLICT ("AddressHash") DO NOTHING` keeps one cache row |

## Example — Standard, Bun + Hono + Drizzle

```ts
const geography = customType<{ data: string; driverData: string }>({ dataType: () => "geography(Point, 4326)" })

export const Branches = pgTable("Branches", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Name: text("Name").notNull(),
  Location: geography("Location").notNull(),
}, (T) => [index("BranchesTenantLocation").using("gist", T.TenantId, T.Location)])

const NearSchema = z.object({
  Lat: z.coerce.number().finite().min(-90).max(90),
  Lng: z.coerce.number().finite().min(-180).max(180),
  RadiusM: z.coerce.number().int().min(100).max(50_000).default(10_000),
  Limit: z.coerce.number().int().min(1).max(100).default(20),
})

export async function NearestBranches(Input: unknown) {
  const { Lat, Lng, RadiusM, Limit } = NearSchema.parse(Input)
  const Point = sql`ST_SetSRID(ST_MakePoint(${Lng}, ${Lat}), 4326)::geography`
  return Db.select({
    Id: Branches.Id,
    Name: Branches.Name,
    DistanceM: sql<number>`round(ST_Distance(${Branches.Location}, ${Point}))`,
  })
    .from(Branches)
    .where(and(ForTenant(Branches), NotDeleted(Branches), sql`ST_DWithin(${Branches.Location}, ${Point}, ${RadiusM})`))
    .orderBy(sql`${Branches.Location} <-> ${Point}`)
    .limit(Limit)
}
```

The migration runs `CREATE EXTENSION IF NOT EXISTS postgis` and `btree_gist` before the index. A radius over 50 km fails the schema (`400 VALIDATION_FAILED`). `DistanceM` is straight-line metres for display and sorting only.

Other stacks: without PostGIS, store `Lat`/`Lng` as `numeric(9,6)`, prefilter with a bounding box on a btree `(TenantId, Lat, Lng)`, then haversine in SQL; switch to PostGIS past a few thousand points per query.

## Verify

- [ ] `[M]` `EXPLAIN` of the nearest query shows the GiST index, not a sequential scan.
- [ ] `[M]` A swapped Cairo pin (`31.24, 30.04`) is refused with `409 OUT_OF_SERVICE_AREA`.
- [ ] `[S]` Provider down: checkout with a pin succeeds; the geocode job retries.
- [ ] `[S]` `grep` of logs for the provider key finds nothing after a forced provider error.
- [ ] `[A]` 5,000 simulated drivers at one ping per 10 s keep p95 upsert under 20 ms.

## Pitfalls

- **`ST_MakePoint(lat, lng)`** → every point mirrored onto the wrong continent → longitude first.
- **Haversine over every row in JS** → full table load per request → spatial index with `ST_DWithin`.
- **Pricing on straight-line distance** → undercharged trips across bridges and ring roads → stored road distance.
- **Geocoding inside the checkout request** → timeouts and bills on every retry → job plus cache.

## Related

`domains/logistics/zones-pricing.md` · `domains/logistics/delivery-assignment.md` · `mobile/background-location.md` · `domains/egypt/addresses-governorates.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/caching.md` · `security/secrets.md`
