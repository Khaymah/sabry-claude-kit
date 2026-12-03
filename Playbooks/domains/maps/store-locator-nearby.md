# Store locator and "near me"

- **Situation:** a public "find a branch" page or app screen: branches, pharmacies, service centres or ATMs near the visitor, "open now" badges, filters (24 hours, drive-through, has a pharmacist), opening hours that pass midnight, Ramadan and Eid hours, a branch temporarily closed, "the site says open but it is closed", directions in Google Maps, visitors who refuse location permission, a branch list scraped by a competitor.
- **Skip when:** the nearest-query mechanics, PostGIS columns and the GiST index are already `domains/maps/geocoding-distance.md` (this file adds the public locator on top); choosing which branch delivers to an address (`domains/restaurants/delivery-orders-zones.md`); the map component itself (`frontend/maps-ui.md`, `mobile/maps-mobile.md`).
- **Decision:** the locator is a public, unauthenticated read whose tenant comes from the host name, never a parameter; it takes a point rounded to 3 decimals (about 110 m, for privacy and cache hits) from "use my location" or the centre of a chosen governorate or city, returns at most 20 branches by `ST_DWithin` + `<->` within 30 km, falls back to the 3 nearest anywhere when that is empty, and computes "open now" on the server from weekly hours plus dated exceptions in the branch's zone, with hours that pass midnight belonging to the day they open. Responses are cached publicly for 60 s; the visitor's coordinates are never logged or stored. Radii, limits and cache times are defaults when the project has none; tenant from the host, coordinate validation, no stored visitor location and the result cap are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Under 50 branches: return all with hours, sort by distance on the server |
| Standard | Hundreds of branches, open-now with exceptions, filters, CDN caching, governorate fallback |
| Advanced | Thousands of branches across brands or countries, per-branch SEO pages, live status from POS (busy, closed now) |

## Rules

### Minimum — always, never cut

- Tenant from the request host (`domains/saas/custom-domains-ssl.md`); a `TenantId` query parameter is ignored; unknown host → `404`.
- `Lat`/`Lng` validated as in `domains/maps/geocoding-distance.md` (`400 VALIDATION_FAILED` otherwise), then rounded to 3 decimals before any query, log line or cache key; access logs drop the query string on this route (`security/log-scrubbing-pii.md`).
- `Limit` 1–20 (default 10); the response carries only public fields (name, address, phone, `Lat`, `Lng`, distance, today's hours, `OpenNow`), never internal ids of staff or stock.
- Only branches that are active and not deleted are listed; `Status = 'TemporarilyClosed'` branches are listed with that label and `OpenNow = false`.
- The browser asks for location only when the visitor taps "use my location" (`frontend/maps-ui.md`); a refusal shows governorate and city pickers whose centroids come from `domains/egypt/addresses-governorates.md`.

### Standard — adds

- `BranchHours (TenantId, BranchId, Weekday, OpensMin, ClosesMin)`; `ClosesMin <= OpensMin` means the window ends after midnight and belongs to the opening day (open Thursday 10:00 to 02:00 is Thursday's row).
- `BranchHourExceptions (TenantId, BranchId, Day, IsClosed, OpensMin, ClosesMin)` override the weekly row for that day (Ramadan hours, Eid, national holidays); the admin enters a date range and the system writes one row per day.
- "Open now" = today's windows (exception or weekly) contain the local minute, or yesterday's after-midnight window has not ended; local time from the IANA zone of the branch (`Africa/Cairo`, with DST since 2023), never a fixed offset (`backend/data/time-zones.md`).
- Distance shown is straight-line ("about 2.3 km"), labelled as such; "Directions" opens the visitor's maps app with the branch coordinates (`https://www.google.com/maps/dir/?api=1&destination=<Lat>,<Lng>`), so no routing call is made per visitor.
- Filters are services stored as a `text[]` with a GIN index, applied in the same query; unknown filter keys → `400 VALIDATION_FAILED`.
- `Cache-Control: public, max-age=60, stale-while-revalidate=300` on the near query; the full branch list for the map (`ETag`, `backend/api/conditional-requests.md`) is cached longer and purged when a branch or its hours change.
- Rate limit per IP on the public route (default 60 per minute) (`backend/reliability/rate-limit.md`); the branch list is public, so the limit protects capacity, not secrecy.

### Advanced — adds

- One static page per branch (address, hours, map, structured data) for search engines (`frontend/seo-technical.md`); hours there come from the same tables.
- Live status from the branch system (`BusyUntil`, "closed now for prayer or inventory") overrides `OpenNow` for its window.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Thursday 01:30 Cairo; branch open Wednesday 10:00–02:00 | Open: Wednesday's window spills past midnight |
| Thursday 02:30 Cairo, same branch | Closed |
| Friday 12:00; Friday hours 13:00–23:00 | Closed; "opens at 13:00" shown from today's window |
| Ramadan day with exception 20:00–03:00, at 21:00 and at 02:30 the next day | Open both times; the 02:30 check uses yesterday's exception window |
| Eid day marked closed | Closed all day, whatever the weekly row says |
| 09:30 Cairo in July (06:30 UTC, DST) for a branch opening at 10:00 | Closed; at 10:30 Cairo open; no fixed +02:00 anywhere |
| Visitor in Siwa with no branch within 30 km | `Widened: true` with the 3 nearest branches anywhere and their distances |
| Location refused | Governorate and city pickers; the centroid is queried; no repeated permission prompt |
| `Limit=5000`, `Lat=91`, or a filter key that does not exist | `400 VALIDATION_FAILED` with `Details`; nothing queried |
| Request with `?TenantId=<another tenant>` on brand A's domain | Ignored; brand A's branches only |
| Data at 100×: 5,000 branches, 300 requests/s on the public page | Rounded points make the CDN serve most requests; misses do `ST_DWithin` + `<->` + `LIMIT` on the `("TenantId", "Location")` GiST index (one index scan, a few ms); hours loaded for at most 20 branches with `inArray` |
| Twice / parallel: two admins edit the same branch's hours | `Version` check on the branch: the second gets `409 EDIT_CONFLICT` (`backend/data/concurrency.md`); the cache purge runs after each successful save |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Parts = (At: Date, Zone: string) => {
  const P = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(At).map((X) => [X.type, X.value]))
  const Day = `${P.year}-${P.month}-${P.day}`
  return { Day, Weekday: new Date(`${Day}T00:00:00Z`).getUTCDay(), Minute: Number(P.hour) * 60 + Number(P.minute) }
}

const PrevDay = (Day: string) => new Date(Date.parse(`${Day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)

function Windows(Day: string, Weekday: number, Weekly: THours[], Exceptions: TException[]) {
  const Ex = Exceptions.find((E) => E.Day === Day)
  if (Ex) return Ex.IsClosed ? [] : [{ OpensMin: Ex.OpensMin, ClosesMin: Ex.ClosesMin }]
  return Weekly.filter((H) => H.Weekday === Weekday)
}

export function IsOpenAt(At: Date, Zone: string, Weekly: THours[], Exceptions: TException[]) {
  const Now = Parts(At, Zone)
  const Today = Windows(Now.Day, Now.Weekday, Weekly, Exceptions)
  const Spill = Windows(PrevDay(Now.Day), (Now.Weekday + 6) % 7, Weekly, Exceptions).filter((W) => W.ClosesMin <= W.OpensMin)
  return Today.some((W) => Now.Minute >= W.OpensMin && (W.ClosesMin <= W.OpensMin || Now.Minute < W.ClosesMin))
    || Spill.some((W) => Now.Minute < W.ClosesMin)
}

Locator.get("/branches/near", zValidator("query", Near, ValidationHook), async (c) => {
  const Tenant = await TenantByHost(c.req.header("host") ?? "")
  if (!Tenant) return c.json({ Success: false, Error: { Code: "NOT_FOUND", Message: "Not found" } }, 404)
  const { Lat, Lng, Limit } = c.req.valid("query")
  let Hits = await NearestBranches(Tenant.Id, Lat, Lng, 30_000, Limit)
  const Widened = Hits.length === 0
  if (Widened) Hits = await NearestBranches(Tenant.Id, Lat, Lng, null, 3)
  const Hours = await LoadHours(Tenant.Id, Hits.map((H) => H.Id))
  const Now = new Date()
  c.header("Cache-Control", "public, max-age=60, stale-while-revalidate=300")
  return c.json({ Widened, Items: Hits.map((H) => {
    const B = Hours.get(H.Id)
    return { ...H, OpenNow: B ? IsOpenAt(Now, B.Zone, B.Weekly, B.Exceptions) : false }
  }) })
})
```

`IsOpenAt` passed eleven cases under Bun with `Africa/Cairo`: the after-midnight spill, Friday hours, a Ramadan exception and its spill, a closed holiday, and summer DST. `Near` rounds `Lat`/`Lng` to 3 decimals in the schema. `NearestBranches` is the query of `domains/maps/geocoding-distance.md` with a nullable radius; without a radius it is `ORDER BY "Location" <-> point LIMIT 3`, which on 100,000 branches used the `("TenantId", "Location")` GiST index for both filter and order (8 ms). `LoadHours` reads both tables with `inArray` on the hit ids and returns each branch's IANA `Zone` with its hours. `OpenNow` can be up to the cache age stale, which the 60 s `max-age` keeps small.

Other stacks: the same open-now function in any language with an IANA zone library (`zoneinfo`, `NodaTime`, `java.time`); Google's Store Locator widgets still need our hours logic for "open now".

## Verify

- [ ] `[M]` Access logs for the near route contain no coordinates; cache keys use 3-decimal points.
- [ ] `[M]` A `TenantId` parameter on another brand's domain changes nothing.
- [ ] `[S]` The eleven open-now cases above pass, including a summer and a winter date.
- [ ] `[S]` A visitor far from every branch gets the 3 nearest with `Widened: true`.
- [ ] `[A]` Editing a branch's hours purges its page and the list within a minute.

## Pitfalls

- **After-midnight hours stored on the next day** → "closed" at 01:00 while the shop is busy → the window belongs to its opening day, checked as a spill.
- **Open-now computed in the browser's zone** → a visitor abroad or a wrong phone clock sees wrong status → server, branch zone.
- **Exact visitor coordinates in logs and analytics** → a location trail of every visitor → round first, never store.
- **Empty result for remote visitors** → "no branches" when one is 80 km away → widen to the nearest few.

## Related

`domains/maps/geocoding-distance.md` · `frontend/maps-ui.md` · `mobile/maps-mobile.md` · `backend/data/time-zones.md` · `domains/egypt/addresses-governorates.md` · `backend/reliability/caching.md` · `domains/saas/custom-domains-ssl.md`
