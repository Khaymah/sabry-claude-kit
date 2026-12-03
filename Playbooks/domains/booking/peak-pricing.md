# Peak and time-based booking prices

- **Situation:** courts and pitches dearer in the evening and on Friday, "سعر الساعة بعد 6 غير الصبح", Ramadan nights after iftar, Eid and summer prices, a 90-minute booking that starts off-peak and ends in peak, the price changing between the slot list and the booking, "اتحاسبت بسعر غير اللي ظاهر".
- **Skip when:** one price per service at all times (a column on the service); menu happy hours (`domains/restaurants/menu-modifiers.md`, priced at add time); delivery surcharges (`domains/logistics/zones-pricing.md`).
- **Decision:** prices are dated rule rows evaluated on the server in the location's zone at the time being served (the slot's local minutes, not the moment of booking), the booked range is split at band boundaries and each segment is priced `rate × minutes ÷ 60` half-up in integer piasters, the itemised result is returned with the slot as a quote and snapshotted on the booking; overlapping rules resolve by priority then id, and nothing recomputes a booked price later. Bands, overlap order, segment versus start-time pricing and codes are the owner's or the project's when stated; server-side pricing, dated rows and the snapshot are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two bands (day, evening) per service, priced at the start time |
| Standard | Weekday and hour bands, dated seasons (Ramadan, Eid, summer), per-segment pricing, quotes, reschedule re-pricing |
| Advanced | Per-resource bands, demand-based prices with a cap, member or corporate rates on top |

## Rules

### Minimum — always, never cut

- The client never sends a price; the server prices from `PriceRules` and ignores any price field.
- `PriceRules (TenantId, LocationId, ServiceId, ResourceId, Weekdays, FromLocalMin, ToLocalMin, ValidFrom, ValidTo, HourlyRateMinor, Priority, Status)` with `CHECK (FromLocalMin < ToLocalMin)` and minutes 0–1440; a band crossing midnight is two rows.
- Bands are evaluated in the booking location's zone (`Africa/Cairo` by default, `backend/data/time-zones.md`) at the minutes being served; never in server UTC.
- The booking stores `PriceMinor` and itemised `PriceLines` (segment, rule id, minutes, rate, amount); later rule edits never touch it.
- Published rules are never edited: a change is a new row with a future `ValidFrom` and the old one gets `ValidTo`, so any past price can be explained.

### Standard — adds

- Segment pricing (default): split `[StartsAt, EndsAt)` at every band edge, price each segment half-up once, sum. The owner may choose "price of the start band for the whole booking"; one rule per tenant, stated in code.
- Overlaps: the matching rule with the highest `Priority` wins, then the most specific scope (resource, service, location, tenant), then the lowest id; saving a rule that ties with another on the same minutes is refused with `409 PRICE_RULE_AMBIGUOUS`.
- Seasons are dated rows entered each year by the owner: Ramadan, Eid and lunar dates move, so they are never computed or hardcoded (`backend/data/working-days-holidays-calendar.md`). Iftar-based bands use per-date rows with that day's local times.
- The slot list returns the price per slot with a `QuoteId` and `ExpiresAt` (default 15 minutes); the booking accepts the quote if unexpired and matching the same service, resource and range, else re-prices and, if different, returns `409 PRICE_CHANGED` with the new price.
- Deposits, promotions and refunds work on the snapshotted price (`domains/booking/deposits-prepayment.md`, `domains/commerce/promotions-pricing-rules.md`).
- Reschedule into another band re-prices by the owner's stated rule (charge the difference, refund it, or keep the original); the difference moves as a payment or refund row.
- VAT, if the business charges it, is a separate line on the priced amount with the dated rate of `domains/billing/vat-egypt.md`; displayed prices and what is charged must match, a point to confirm with the owner's lawyer for consumer-protection display rules.

### Advanced — adds

- Demand prices (a multiplier when a day is 80% booked) are capped by a stored maximum, shown before booking and recorded on the quote; never raised after the quote.
- Member and corporate rates are rules with a customer-group scope, evaluated after the peak band by the owner's stacking order.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Court 17:30–19:00, off-peak 200.00/h until 18:00, peak 300.00/h after | 30 min × 200 = 100.00 plus 60 min × 300 = 300.00; total 400.00, two lines |
| 45 minutes at 333.33/h | 333.33 × 45 ÷ 60 = 249.9975 → 250.00 half-up, once per segment |
| Booking 23:00–01:00 Thursday into Friday | Split at local midnight; Friday's rule prices 00:00–01:00 |
| Ramadan band 19:00–02:00 from 1 to 29 Ramadan | Dated rows per date; the night of the 30th uses whatever rows exist that date, never a computed lunar date |
| Egypt DST night inside a booking | Segments walk instants and read local minutes per instant; no hour priced twice or skipped |
| Rule changed after the customer saw 300.00, quote still valid | Booked at the quote's 300.00 |
| Quote expired and the price rose | `409 PRICE_CHANGED` with the new price; nothing booked |
| Body posts `PriceMinor: 100` or another customer's `QuoteId` | Price ignored; a foreign or other-tenant quote id → `404 QUOTE_NOT_FOUND` |
| Booking range over 24 hours | `400 VALIDATION_FAILED` before pricing |
| Data at 100×: 5,000 slot prices per page load on a busy evening | Rules for the location loaded once per request (a few dozen rows, cached per rule version); pricing is pure CPU; quotes are one insert each, purged daily by `ExpiresAt` |
| Twice / parallel: two customers book the same quoted slot | The booking constraint decides the slot (`domains/booking/double-booking.md`); the loser gets `409 SLOT_TAKEN` and its quote is unused |

## Example — Standard, Bun + Hono + Drizzle

```ts
const WeekdayIndex: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const Formats = new Map<string, Intl.DateTimeFormat>()

function LocalAt(F: Intl.DateTimeFormat, At: Date) {
  const P = Object.fromEntries(F.formatToParts(At).map((X) => [X.type, X.value]))
  return { Day: `${P.year}-${P.month}-${P.day}`, Weekday: WeekdayIndex[P.weekday], Minute: Number(P.hour) * 60 + Number(P.minute) }
}

export function PriceRange(Rules: TPriceRule[], BaseHourlyMinor: bigint, StartsAt: Date, EndsAt: Date, Zone: string) {
  const Minutes = (EndsAt.getTime() - StartsAt.getTime()) / 60_000
  if (!Number.isInteger(Minutes) || Minutes <= 0 || Minutes > 1440) throw new AppError("VALIDATION_FAILED", 400)
  const F = Formats.get(Zone) ?? Formats.set(Zone, new Intl.DateTimeFormat("en-GB", { timeZone: Zone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })).get(Zone)!
  const Segments: { RuleId: string | null; Rate: bigint; Minutes: number }[] = []
  let L = LocalAt(F, StartsAt)
  for (let I = 0; I < Minutes; I++) {
    if (I > 0) L = (L.Minute + 1) % 15 === 0 ? LocalAt(F, new Date(StartsAt.getTime() + I * 60_000)) : { ...L, Minute: L.Minute + 1 }
    const Hit = Rules
      .filter((R) => R.Weekdays.includes(L.Weekday) && L.Minute >= R.FromLocalMin && L.Minute < R.ToLocalMin && L.Day >= R.ValidFrom && (R.ValidTo === null || L.Day <= R.ValidTo))
      .sort((A, B) => B.Priority - A.Priority || B.Specificity - A.Specificity || A.Id.localeCompare(B.Id))[0]
    const RuleId = Hit?.Id ?? null
    const Last = Segments.at(-1)
    if (Last && Last.RuleId === RuleId) Last.Minutes++
    else Segments.push({ RuleId, Rate: Hit?.HourlyRateMinor ?? BaseHourlyMinor, Minutes: 1 })
  }
  const Lines = Segments.map((S) => ({ ...S, AmountMinor: (S.Rate * BigInt(S.Minutes) + 30n) / 60n }))
  return { Lines, TotalMinor: Lines.reduce((Sum, L) => Sum + L.AmountMinor, 0n) }
}
```

Pure and deterministic: tests feed rules and instants (the 17:30–19:00 split, the 45-minute rounding, the DST night). Local time is re-read from the zone at every local quarter hour, where every offset change and midnight fall, and counted forward in between, so a 90-minute booking costs 7 zone conversions, not 90. `Specificity` is set when rules are loaded (resource 3, service 2, location 1, tenant 0). Rules come from one tenant- and location-filtered query of `Status = 'Published'` rows; a minute walk of at most 1,440 steps per booking is cheap, and slot lists price each slot length once per band pattern.

## Verify

- [ ] `[M]` A client-sent price is ignored; the booked price equals the server quote.
- [ ] `[M]` Editing a rule leaves existing bookings' `PriceMinor` and `PriceLines` unchanged.
- [ ] `[S]` A booking across a band edge yields two lines that sum to the total; 45 minutes at 333.33/h is 250.00.
- [ ] `[S]` Booking with an expired quote at a new price returns `409 PRICE_CHANGED`.
- [ ] `[A]` A demand multiplier never exceeds its stored cap.

## Pitfalls

- **Pricing by the booking moment** → a booking made at noon for 20:00 gets the noon price → price the served minutes.
- **Bands in server UTC** → peak starts two or three hours off → location zone.
- **Hourly rate × hours as a float** → 0.75 h × 333.33 drifts → integer minutes, one half-up per segment.
- **Hardcoded Ramadan dates** → wrong next year → dated rows.

## Related

`domains/booking/availability.md` · `domains/booking/deposits-prepayment.md` · `domains/booking/multi-location.md` · `domains/logistics/zones-pricing.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `backend/data/effective-dating.md`
