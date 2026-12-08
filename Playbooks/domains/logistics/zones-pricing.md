# Delivery zones and pricing

- **Situation:** delivery price by area or district (not only governorate), distance tiers ("first 5 km 30 EGP, then 5 per km"), weight and size surcharges, express, night or Friday surcharge, COD fee, price quoted when the customer books, "the price changed after I ordered".
- **Skip when:** a flat fee per governorate is enough: `domains/commerce/shipping.md` covers that; or the courier's rate API prices every parcel and we only pass it on.
- **Decision:** the price is computed only on the server by one pure function from versioned rate tables (zone, distance tier, surcharges), returned as an itemised quote with an id and expiry, and the booking stores that quote's lines and total; later rate changes never touch a booked delivery.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Zones as named areas with a fixed fee, server-side price, snapshot on the order |
| Standard | Distance tiers, weight brackets, surcharges, quotes with expiry, rate versions |
| Advanced | Polygon zones (PostGIS), time-of-day pricing, per-customer contract rates, dynamic surge |

## Rules

### Minimum — always, never cut

- Amounts follow `backend/data/money.md`: integer minor units (`bigint`) plus currency; distances in meters and weights in grams as integers, never floats in km or kg.
- The client sends addresses or coordinates, never a price; the server prices, and any price field in the request is ignored.
- A pickup or drop point outside every zone is `409 OUT_OF_SERVICE_AREA` (default code; keep the project's), never a zero or default fee.
- Edge bounds: latitude −90..90 and longitude −180..180 (and inside the tenant's service bounding box), grams 1–1,000,000, dimensions 1–300 cm, COD amount 0 to 10^9 piasters; anything else is 400.
- The quote endpoint is rate limited per customer and IP (each call may hit a paid maps API); quotes carry `TenantId` and `CustomerId`, and booking accepts a quote id only when both match the caller, else 404.
- The booking stores `DeliveryFeeMinor`, the itemised `PriceLines` (base, distance, weight, surcharges, COD fee, VAT) and the `RateVersionId` used.

### Standard — adds

- Rate tables are versioned: `RateVersions(Id, EffectiveFrom, Status)`; editing rates creates a new version with a future `EffectiveFrom`, never updates rows in a published one.
- Distance tiers are half-open ranges in meters `[FromM, ToM)` with a `CHECK (FromM < ToM)` and a no-overlap exclusion constraint per version (`EXCLUDE USING gist ("TenantId" WITH =, "RateVersionId" WITH =, int4range("FromM", "ToM") WITH &&)`, needs `btree_gist`); per-km charges round the distance up to the tier's unit once, stated in code (`Ceil(Meters / 1000)`).
- Distance is the routing distance from a maps provider when available, cached per (origin cell, destination cell); if the provider fails, fall back to straight-line × a stored factor (default 1.3) and mark the quote `Estimated`.
- Chargeable weight = max(actual grams, volumetric grams from stored dimensions ÷ divisor), computed on the server.
- Surcharges are rows with a type (`Express`, `Night`, `Friday`, `Remote`, `Cod`, `Fragile`), an amount or basis points, and conditions; time-based ones are evaluated in `Africa/Cairo` at the pickup time, not the request time.
- `Quotes(Id, Lines, TotalMinor, ExpiresAt, InputHash)`: booking with a quote id re-checks the input hash and expiry; expired or changed input → `409 QUOTE_EXPIRED` with a fresh quote.
- VAT is its own line, computed per price line and rounded once per line, then summed, with the rate and rounding rule of `domains/billing/vat-egypt.md` (its dated rate table; confirm with the owner's accountant).

### Advanced — adds

- Polygon zones in PostGIS with a GiST index; a point on two polygons picks the one with the highest `Priority`, so overlaps are deterministic.
- Contract rates per business customer override the public version for that customer only, with their own versions.
- Surge multipliers are capped (stored max), shown to the customer before booking, and recorded on the quote.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Distance exactly 5,000 m with tier `[0, 5000)` and `[5000, 10000)` | Falls in the second tier; the half-open rule is in a test |
| 7,001 m in tier `[5000, 10000)` priced per km beyond the tier start | 2,001 m extra → 3 km under `Ceil`; the rounding rule is written once and tested |
| Customer quoted at 23:58, books at 00:03 when the night surcharge ends | Quote still valid until `ExpiresAt`; the booked price is the quote's, not a re-price |
| Rates change at midnight; quote taken at 23:50 for a booking at 00:10 | Quote keeps its `RateVersionId`; a new quote after midnight uses the new version |
| Drop point on the border of two zones | Resolved by zone priority; the same point always prices the same |
| Maps provider down | Straight-line fallback with the factor; quote marked `Estimated`; never blocks booking unless the owner says so |
| Request body includes `"Fee": 0` | Ignored; server price used |
| Weight `0` or negative, or a 2,000 kg parcel on a bike service | `400` for invalid input; over the service maximum → `409 OVER_SERVICE_LIMIT` |
| Admin edits a rate in a published version | Refused; must create a new version; booked deliveries unchanged |
| Customer books with a quote id issued to another customer or tenant | `404`; the quote lookup filters `TenantId` and `CustomerId` |
| A script calls the quote endpoint 10,000 times a minute | Rate limit answers `429` after the per-customer budget; the maps provider is called only on a cache miss per (origin cell, destination cell) |
| Data at 100×: 1M quotes per day (≈12/s) | Quotes are one insert each, read by primary key at booking; purged daily in batches of 10,000 by index `(ExpiresAt)` after 7 days; pricing is pure CPU plus one cached rate lookup per version |
| Twice / parallel: the app books the same quote twice | Unique `(TenantId, QuoteId)` on bookings; the second returns the existing booking (`backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function PriceDelivery(R: TRateVersion, Input: { Meters: number; Grams: number; PickupAt: Date; IsCod: boolean; CodMinor: bigint }) {
  const Tier = R.Tiers.find((T) => Input.Meters >= T.FromM && Input.Meters < T.ToM)
  if (!Tier) throw new AppError("OUT_OF_SERVICE_AREA", 409)
  const Km = BigInt(Math.ceil(Math.max(0, Input.Meters - Tier.FromM) / 1000))
  const Lines: { Kind: string; AmountMinor: bigint }[] = [
    { Kind: "Base", AmountMinor: Tier.BaseMinor },
    { Kind: "Distance", AmountMinor: Km * Tier.PerKmMinor },
  ]
  const Bracket = R.WeightBrackets.find((B) => Input.Grams > B.FromG && Input.Grams <= B.ToG)
  if (!Bracket) throw new AppError("OVER_SERVICE_LIMIT", 409)
  Lines.push({ Kind: "Weight", AmountMinor: Bracket.ExtraMinor })
  const CairoHour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", hourCycle: "h23" }).format(Input.PickupAt))
  for (const S of R.Surcharges) if (S.Kind === "Night" && (CairoHour >= S.FromHour || CairoHour < S.ToHour)) Lines.push({ Kind: "Night", AmountMinor: S.AmountMinor })
  if (Input.IsCod) Lines.push({ Kind: "Cod", AmountMinor: (Input.CodMinor * R.CodFeeBps + 5_000n) / 10_000n })
  const Subtotal = Lines.reduce((Sum, L) => Sum + L.AmountMinor, 0n)
  const Vat = Lines.reduce((Sum, L) => Sum + (L.AmountMinor * R.VatBps + 5_000n) / 10_000n, 0n)
  return { Lines: [...Lines, { Kind: "Vat", AmountMinor: Vat }], TotalMinor: Subtotal + Vat, RateVersionId: R.Id }
}
```

A pure function: tests feed it a rate version and inputs, no database. The night window wraps midnight, hence the `||`.

Other stacks: same pure function; PostGIS `ST_Contains` for polygon zones in any ORM.

## Verify

- [ ] `[M]` A request with a client-sent fee is priced by the server; a point outside all zones is rejected.
- [ ] `[M]` Changing rates leaves booked deliveries' `DeliveryFeeMinor` unchanged.
- [ ] `[S]` 4,999 m, 5,000 m and 5,001 m price into the expected tiers and km.
- [ ] `[S]` Booking with an expired quote returns 409 and a fresh quote.
- [ ] `[A]` A point inside two overlapping polygons always gets the higher-priority zone.

## Pitfalls

- **Distance in float km** → `4.9999` lands in the wrong tier → integer meters, half-open ranges.
- **Re-pricing at dispatch** → customer charged a different fee than shown → booking stores the quote.
- **Surcharge hours checked in server UTC** → night fee two hours off → Cairo time of pickup.

## Related

`domains/commerce/shipping.md` · `backend/data/money.md` · `domains/billing/vat-egypt.md` · `backend/data/time-zones.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/caching.md`
