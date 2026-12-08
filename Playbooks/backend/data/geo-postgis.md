# PostGIS areas and map viewports

- **Situation:** drawing service areas, districts or delivery zones on a map, uploading a GeoJSON or KML boundary, "is this address inside our area", "the pin on the border was rejected", zones that overlap, a map screen showing thousands of branches, units or listings, "the map is slow when zoomed out", distances that come out in degrees.
- **Skip when:** points, geocoding, "nearest" and distances: `domains/maps/geocoding-distance.md`. Prices per zone: `domains/logistics/zones-pricing.md`. Live driver pings: `mobile/background-location.md`. A governorate and city picker with no map: `domains/egypt/addresses-governorates.md`.
- **Decision:** areas are `geometry(MultiPolygon, 4326)` validated on save (valid, size and vertex caps, inside the tenant's country box), stored as drawn, and tested with `ST_Covers` so a point on the border is inside; large boundaries are also stored subdivided for lookups; map screens query points by the viewport box with a hard `LIMIT` and return grid clusters when zoomed out. Caps, codes and the overlap rule are defaults when the project has none; the tenant filter, edge validation and parameterised coordinates are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few areas drawn by an admin; a point-in-area check; a map of under 500 points |
| Standard | Uploaded boundaries, overlap rules, viewport queries with clustering |
| Advanced | Boundaries with tens of thousands of vertices, 100k+ points on a map, vector tiles |

## Rules

### Minimum — always, never cut

- One SRID: 4326, enforced by the column type `geometry(MultiPolygon, 4326)`; input polygons are wrapped with `ST_Multi(ST_SetSRID(…, 4326))`.
- Coordinates and GeoJSON reach SQL only as bound parameters (`ST_GeomFromGeoJSON($1)`), never concatenated WKT.
- Validate an area at the edge before saving: GeoJSON body ≤ 1 MB, type `Polygon` or `MultiPolygon`, every position exactly `[lng, lat]` and every ring closed with at least 4 positions (checked in Zod: PostGIS throws a `500`-grade error on an open ring), ≤ 5,000 vertices (`ST_NPoints`), `ST_IsValid` true, area between 1,000 m² and 50,000 km² (`ST_Area(Area::geography)`), and fully inside the tenant's country bounding box. Governorate-sized boundaries are Advanced: ≤ 5 MB, ≤ 100,000 vertices, area cap raised per tenant, stored with `AreaPieces`. Any failure → `400 VALIDATION_FAILED` with `Details` naming `Area` and the reason (`ST_IsValidReason`), never a silent `ST_MakeValid` that changes the shape.
- Point-in-area uses `ST_Covers(Area, Point)` (border points are inside); `ST_Contains` rejects them.
- Points stored as `geography` (`domains/maps/geocoding-distance.md`) are cast to `geometry` for area tests: `"Location"::geometry`.
- Metres come only from `geography` (`ST_Distance`, `ST_DWithin`, `ST_Buffer` on geography); `ST_Distance` or `ST_Buffer` on 4326 `geometry` works in degrees.
- Every area and map query carries `TenantId`; area ids in requests are loaded through it (another tenant's → `404`).

### Standard — adds

- GiST index on `Area` (and `("TenantId", "Area")` with `btree_gist` when tenants share the table).
- Overlap rule, per the owner: either overlaps are allowed and a point in two areas picks the highest `Priority` then lowest `Id`, or saving an area that overlaps another active area by more than 1 m² is `409 AREA_OVERLAP` with the other area's id. The check runs under `pg_advisory_xact_lock` per tenant, since `&&` in an exclusion constraint compares bounding boxes, not shapes.
- Viewport query: `"Location" && ST_MakeEnvelope($MinLng, $MinLat, $MaxLng, $MaxLat, 4326)::geography`, validated bounds (`MinLng < MaxLng`, `MinLat < MaxLat`, span ≤ 2° by default), `LIMIT 500`, only the columns the pin needs.
- Zoomed out (span over the cap or more than 500 hits): return clusters from `ST_SnapToGrid("Location"::geometry, Cell)` grouped with `count(*)`, the cell size derived from the span, at most 400 cells.
- Areas sent to the map are simplified for display (`ST_SimplifyPreserveTopology`, tolerance by zoom) and serialised with `ST_AsGeoJSON(…, 6)`; lookups always use the stored, unsimplified shape.
- Editing an area creates a new version when orders or quotes reference it (`backend/data/versioned-records-history.md`); a booked order keeps the area it was priced in.

### Advanced — adds

- Boundaries above ~2,000 vertices also go into `AreaPieces(AreaId, Piece)` from `ST_Subdivide(Area, 256)`, rebuilt in the same transaction as the area; point lookups query the pieces.
- Map layers over 100k points served as vector tiles (`ST_AsMVT`) cached per tile and tenant.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer pin exactly on the shared border of zones A and B | `ST_Covers` returns both; the higher `Priority` wins, ties by lowest `Id`; never "outside every zone" |
| Uploaded polygon draws a figure eight (self-intersection) | `400 VALIDATION_FAILED`, `Details: [{ Field: "Area", Code: "invalid", Params: { Reason: "Self-intersection" } }]` |
| GeoJSON with coordinates as `[lat, lng]` | Outside the tenant's country box → `400`. A swap that stays in the box (Cairo `[30.04, 31.24]` swapped lands near Alexandria) passes every geometry check, so the upload screen draws the shape on the map and the admin confirms before saving; the API never swaps axes by guessing |
| GeoJSON of 40 MB or 300,000 vertices | Body over the limit → `413`; under the body limit but over the vertex cap (5,000, or 100,000 at Advanced) → `400` with `Code: "too_big"` |
| Two admins save overlapping zones at the same moment (overlap not allowed) | The advisory lock serialises them; the second sees the first and gets `409 AREA_OVERLAP` |
| Attacker: tenant B tests a point against tenant A's `ZoneId` | Zone loaded with `TenantId`: `404 ZONE_NOT_FOUND` |
| Viewport `MinLng > MaxLng`, NaN, or the whole world at zoom 2 | Malformed → `400`; a valid but huge span returns clusters, never 200k pins |
| "Within 500 m of this zone" computed with `ST_Buffer(Area, 500)` on geometry | A 500-degree buffer covering the planet; the rule is `ST_DWithin(Area::geography, Point, 500)` |
| Data at 100×: 200k listings, map pans at 30 requests/s | GiST on `Location`, viewport `&&` plus `LIMIT 500`, five selected columns; p95 under 50 ms; clusters served when the box holds more |
| Data at 100×: governorate boundary of 60,000 vertices, 1,000 lookups/s | Lookups hit `AreaPieces` (256 vertices each): one small polygon tested per lookup instead of 60,000 edges |
| Twice / parallel: the same area upload retried after a timeout | Idempotency key on the save (`backend/reliability/idempotency.md`); one area, the retry returns it |

## Example — Standard, Bun + Hono + Drizzle

```ts
const multiPolygon = customType<{ data: string; driverData: string }>({ dataType: () => "geometry(MultiPolygon, 4326)" })

export const Zones = pgTable("Zones", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Name: text("Name").notNull(),
  Priority: integer("Priority").notNull().default(0),
  Area: multiPolygon("Area").notNull(),
}, (T) => [index("ZonesArea").using("gist", T.TenantId, T.Area)])

export async function SaveZone(TenantId: string, Name: string, GeoJson: string, Box: TCountryBox) {
  if (GeoJson.length > 1_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Area", Code: "too_big" }])
  return db.transaction(async (Tx) => {
    const [Check] = await Tx.execute<{ Valid: boolean; Reason: string; Points: number; AreaM2: number; InBox: boolean; Kind: string }>(sql`
      WITH G AS (SELECT ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(${GeoJson}), 4326)) AS A)
      SELECT ST_IsValid(A) AS "Valid", ST_IsValidReason(A) AS "Reason", ST_NPoints(A) AS "Points",
        ST_Area(A::geography) AS "AreaM2", GeometryType(A) AS "Kind",
        ST_CoveredBy(A, ST_MakeEnvelope(${Box.MinLng}, ${Box.MinLat}, ${Box.MaxLng}, ${Box.MaxLat}, 4326)) AS "InBox" FROM G`)
    const Problem = Check.Kind !== "MULTIPOLYGON" ? "type" : !Check.Valid ? "invalid" : Check.Points > 5000 ? "too_big"
      : Check.AreaM2 < 1_000 || Check.AreaM2 > 50_000_000_000 ? "out_of_range" : !Check.InBox ? "out_of_range" : null
    if (Problem) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Area", Code: Problem, Params: Problem === "invalid" ? { Reason: Check.Reason } : undefined }])
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('Zones'), hashtext(${TenantId}))`)
    const [Clash] = await Tx.execute<{ Id: string }>(sql`
      SELECT Z."Id" FROM "Zones" AS Z WHERE Z."TenantId" = ${TenantId} AND Z."IsDeleted" = false
        AND ST_Intersects(Z."Area", ST_SetSRID(ST_GeomFromGeoJSON(${GeoJson}), 4326))
        AND ST_Area(ST_Intersection(Z."Area", ST_SetSRID(ST_GeomFromGeoJSON(${GeoJson}), 4326))::geography) > 1 LIMIT 1`)
    if (Clash) throw new AppError("AREA_OVERLAP", 409, { ZoneId: Clash.Id })
    const [Row] = await Tx.insert(Zones).values({ TenantId, Name, Area: sql`ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(${GeoJson}), 4326))` }).returning({ Id: Zones.Id })
    return Row
  })
}

export const ZoneForPoint = (TenantId: string, Lat: number, Lng: number) =>
  db.select({ Id: Zones.Id, Name: Zones.Name }).from(Zones)
    .where(and(eq(Zones.TenantId, TenantId), NotDeleted(Zones), sql`ST_Covers(${Zones.Area}, ST_SetSRID(ST_MakePoint(${Lng}, ${Lat}), 4326))`))
    .orderBy(desc(Zones.Priority), asc(Zones.Id)).limit(1)
```

`Lat`/`Lng` arrive validated by the route schema of `domains/maps/geocoding-distance.md`; `TCountryBox` is the tenant's country box from `SystemSettings` (Egypt roughly 24.7–36.9 E, 21.7–31.7 N). The route parses the body with a Zod schema first (`type`, positions of exactly two finite numbers, closed rings of at least 4 positions), so malformed GeoJSON is a `400` before PostGIS sees it; an open ring that reached `ST_IsValid` would throw instead of returning `false`. `hashtext` collisions only make two tenants wait for each other briefly.

Other stacks: the SQL is the same through Prisma `$queryRaw` or Laravel `DB::select` with bindings; Turf.js may pre-check shapes in the browser, the database check stays.

## Verify

- [ ] `[M]` A point on a zone's border is inside; a self-intersecting upload returns `400` with the reason.
- [ ] `[M]` `grep -rn "ST_Distance\|ST_Buffer" src/` shows only geography arguments where metres are meant.
- [ ] `[S]` `EXPLAIN` of the viewport query uses the GiST index; a world-sized box returns clusters, never more than 500 pins.
- [ ] `[S]` Two parallel overlapping saves: one succeeds, one `409`.
- [ ] `[A]` Lookups on a 60,000-vertex boundary use `AreaPieces` and stay under 5 ms.

## Pitfalls

- **`ST_Contains` for "inside the zone"** → border addresses rejected → `ST_Covers`.
- **`ST_MakeValid` on every upload** → a zone silently becomes a different shape → reject with the reason.
- **Exclusion constraint with `&&` to stop overlaps** → rejects zones whose boxes touch → shape check under a lock.
- **Simplified geometry used for lookups** → points near the edge flip zones → simplify only for display.

## Related

`domains/maps/geocoding-distance.md` · `domains/logistics/zones-pricing.md` · `mobile/background-location.md` · `backend/data/multi-tenancy.md` · `backend/api/request-validation.md`
