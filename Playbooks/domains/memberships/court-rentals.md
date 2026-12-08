# Court and pitch rentals

- **Situation:** renting padel, tennis, squash or football pitches by the hour (حجز ملعب بادل / خماسي): fixed start times, peak and off-peak prices, member and guest prices, lights fee at night, four players splitting the price, holding the court while paying online, weekly fixed bookings for a season, rain on outdoor courts, no-shows, Ramadan late-night hours.
- **Skip when:** renting equipment or vehicles by unit (`domains/booking/rentals-equipment-vehicles.md`); classes on a court with a coach (`domains/memberships/class-bookings.md`, `domains/memberships/sports-academies.md`).
- **Decision:** each court is a resource guarded by the exclusion constraint of `domains/booking/double-booking.md` (holds, `23P01` → `409 SLOT_TAKEN`); a booking starts on the court's local time grid and is priced by the server segment by segment (default 30 minutes) from dated rate rows per weekday and local time band, member or guest, rounded once, and the price is snapshotted on the booking; player shares are rows that sum exactly to the price. Grid, bands, policies and codes are the owner's when stated and defaults otherwise; the constraint, server-side pricing and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few courts, reception books by phone, one price per hour |
| Standard | Online booking with holds, peak bands, member prices, cancellation and no-show rules |
| Advanced | Split payments between players, season bookings, lights by sunset, rain policy, many clubs |

## Rules

### Minimum — always, never cut

- Court bookings live in the `Bookings` table of `domains/booking/double-booking.md` with `ResourceId` = court; blocks (maintenance, academy sessions, tournaments) are rows of the same table, so nothing can be sold over them.
- The client sends court, `StartsAt` and `Minutes`; the server checks the grid (start on a multiple of the step in local time, default 30), duration (step to 240 minutes, multiple of the step) and the booking horizon (default 14 days), else `400 VALIDATION_FAILED`.
- Price is computed on the server from rate rows; any price, band or member flag in the body is ignored. Member price applies only when the logged-in or selected member holds an active membership on that local date.
- The court is loaded with `TenantId`; another tenant's court → `404 COURT_NOT_FOUND`.
- The price, the rate version and the player shares are stored on the booking; later rate changes never reprice it.

### Standard — adds

- `CourtRates (CourtType, Weekday, FromMinute, ToMinute, MemberPerHourMinor, GuestPerHourMinor, ActiveFrom)`; bands cover the opening hours without gaps; a segment with no band → `409 COURT_CLOSED`. Rounding is once on the summed numerator (`backend/data/money.md`).
- A segment after midnight takes the next weekday's band (Ramadan nights 22:00–02:00 are rows on both weekdays).
- Online bookings start `Held` for 10 minutes until paid (`domains/payments-egypt/gateway-checkout.md`); reception bookings are `Confirmed` with the owner's deposit rule.
- Cancellation: free until the owner's window (default 24 hours before), later charged in full or as the deposit (`domains/booking/cancellations.md`); a no-show is charged and counted; after 2 no-shows in 60 days the customer must prepay online.
- Weekly fixed bookings (حجز ثابت) are materialised occurrences for the season (`domains/booking/recurring.md`); each occurrence goes through the constraint, and conflicts are listed to staff, never skipped silently.
- Outdoor rain policy: the club cancels affected bookings with one action; each gets a refund or a credit per the owner, once, keyed by booking.

### Advanced — adds

- Split payment: `CourtBookingShares (BookingId, PlayerPhone, ShareMinor, PaidMinor)` from an equal split with the remainder on the organiser; each player pays by link; the booking is confirmed when the organiser's share (or the deposit) is paid, and the organiser owes unpaid shares.
- Lights fee per segment after the month's lights-on time (a dated row per month and club), added as its own line.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two players book court 2 at 20:00 at the same moment | One insert wins; the other gets `409 SLOT_TAKEN` with the nearest free slots |
| 90 minutes from 16:30, off-peak 300 EGP/h until 17:00, peak 500 EGP/h after | 150 + 500 = 650 EGP |
| Start 20:15 on a 30-minute grid, or `Minutes` 45 | `400 VALIDATION_FAILED` (`off_grid` / `invalid_duration`) |
| Ramadan booking 23:30–01:00 on Thursday | 23:30–00:00 priced on Thursday's band, 00:00–01:00 on Friday's band |
| Online hold not paid in 10 minutes | Expires inside the next insert's transaction; the court is free again |
| 4 players split 650 EGP | Shares 162.50 each; split 1,000 EGP in 3: organiser 333.34, others 333.33 |
| Guest posts `IsMember: true` or `PriceMinor: 1` | Ignored; price from the server with the guest band |
| Weekly Tuesday 21:00 for 16 weeks, week 7 already has a tournament block | 15 occurrences created, week 7 listed as a conflict to staff |
| Another tenant's court id | `404 COURT_NOT_FOUND` |
| Data at 100×: 300 courts in 20 clubs, availability grid for 14 days | One bookings query per club and range on the constraint's gist index; rates cached per club; the grid is computed in memory |
| Twice / parallel: the same customer double-taps "book" | Idempotency key returns the first booking; without one, the second hits `23P01` → `409 SLOT_TAKEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRate = { Weekday: number; FromMinute: number; ToMinute: number; MemberPerHourMinor: bigint; GuestPerHourMinor: bigint }

const Days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

function LocalParts(At: Date, Zone: string) {
  const P = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: Zone, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit" })
    .formatToParts(At).map((X) => [X.type, X.value]))
  return { Weekday: Days.indexOf(P.weekday), Minute: Number(P.hour) * 60 + Number(P.minute) }
}

export function QuoteCourt(Rates: TRate[], StartsAt: Date, Minutes: number, Zone: string, IsMember: boolean, Step = 30) {
  if (!Number.isInteger(Minutes) || Minutes < Step || Minutes > 240 || Minutes % Step) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Minutes", Code: "invalid_duration" }])
  if (LocalParts(StartsAt, Zone).Minute % Step) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "StartsAt", Code: "off_grid" }])
  let Numerator = 0n
  for (let M = 0; M < Minutes; M += Step) {
    const L = LocalParts(new Date(StartsAt.getTime() + M * 60_000), Zone)
    const R = Rates.find((X) => X.Weekday === L.Weekday && X.FromMinute <= L.Minute && L.Minute < X.ToMinute)
    if (!R) throw new AppError("COURT_CLOSED", 409)
    Numerator += (IsMember ? R.MemberPerHourMinor : R.GuestPerHourMinor) * BigInt(Step)
  }
  return (Numerator + 30n) / 60n
}

export function SplitShares(TotalMinor: bigint, Players: number) {
  if (!Number.isInteger(Players) || Players < 1 || Players > 22) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Players", Code: "out_of_range" }])
  const Each = TotalMinor / BigInt(Players)
  return Array.from({ length: Players }, (_, I) => (I === 0 ? TotalMinor - Each * BigInt(Players - 1) : Each))
}
```

`Rates` are the rows in force on the booking's local date for the court's type; the booking insert follows `CreateBooking` of `domains/booking/double-booking.md` (expire stale holds of the court, insert, `23P01` → `409 SLOT_TAKEN`) with `OccupiedFrom = StartsAt`, `OccupiedUntil = StartsAt + Minutes` and the quoted price. Index 0 of the shares is the organiser. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run with Bun: the 16:30 and Ramadan midnight rows above give 650 EGP and the two weekday bands.

Other stacks: the same pure quote function; Luxon or `Temporal` for local parts where available.

## Verify

- [ ] `[M]` 20 parallel bookings of one court and hour: one succeeds.
- [ ] `[M]` A price sent by the client never reaches the booking row.
- [ ] `[S]` Quotes across the 17:00 band edge, across midnight and on the DST change nights in April and October match hand-computed values.
- [ ] `[S]` A third no-show forces prepayment.
- [ ] `[A]` Shares always sum to the booking price; the organiser carries the remainder.

## Pitfalls

- **Price for the whole booking from the start time's band** → 90 minutes priced off-peak when 60 were peak → price per segment.
- **Hours computed with a fixed +02:00** → bands off by an hour in summer time → zone-aware local parts.
- **Trusting the app's price** → 1-piastre bookings → server-side quote.
- **Academy and maintenance kept in another calendar** → the court sold over a training session → blocks in the same table.

## Related

`domains/booking/double-booking.md` · `domains/booking/availability.md` · `domains/booking/cancellations.md` · `domains/booking/recurring.md` · `domains/memberships/sports-academies.md` · `domains/payments-egypt/payment-links.md`
