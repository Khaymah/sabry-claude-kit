# Buffers, notice and booking windows

- **Situation:** cleaning time between sessions, setup before a court or room, travel time for home visits, "لازم الحجز قبلها بـ 24 ساعة", same-day bookings only until noon, bookings open for next week every Sunday at 10:00, "الناس حجزت ورا بعض من غير وقت تنضيف", staff squeezing a client in anyway.
- **Skip when:** the slot maths itself (`domains/booking/availability.md` subtracts busy ranges and cuts slots); a single fixed buffer and the default one-hour notice are all the business has.
- **Decision:** buffers, minimum notice, maximum horizon, same-day cut-off and window opening are rows on the service (with optional resource extras), evaluated on the server at write time against the injected clock (instants for notice, Cairo local dates for horizon and cut-off), and the resulting occupied range is snapshotted on the booking so later setting changes never move existing bookings; the exclusion constraint on the occupied range is what keeps the buffer. Values, which buffers may pass closing time and codes are the owner's or the project's when stated; server-side checks, the snapshot and the constraint are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One buffer after each service, one notice for everything |
| Standard | Before and after buffers, per-service notice and horizon, same-day cut-off, resource cleaning time, staff override |
| Advanced | Booking windows that open at a set time, travel buffers between home visits, changeover times between service types |

## Rules

### Minimum — always, never cut

- `Services (DurationMin, BufferBeforeMin, BufferAfterMin, MinNoticeMin, MaxHorizonDays, SameDayCutoffMin)` (`SameDayCutoffMin` is minutes after local midnight, nullable) with `CHECK` bounds (buffers 0–240, notice 0–43,200 minutes, horizon 1–366 days).
- The booking stores `OccupiedFrom = StartsAt − BufferBefore` and `OccupiedUntil = EndsAt + BufferAfter` at creation; the exclusion constraint of `domains/booking/double-booking.md` runs on that range, so a booking inside someone's cleaning time fails with `409 SLOT_TAKEN`.
- Notice and horizon are checked in the write path, not only in the slot list: `StartsAt − Now < MinNotice` → `400 BOOKING_INSIDE_NOTICE`; local date of `StartsAt` after today + `MaxHorizonDays` → `400 BOOKING_BEYOND_HORIZON`. `Now` is the server's injected clock, never the client's.
- Changing a buffer or notice affects new bookings only; existing rows keep their occupied range and are never re-expanded by a migration without the owner's explicit decision.
- Buffers are never billed and never shown to the customer; the customer sees `StartsAt` and `EndsAt` only.

### Standard — adds

- Resource extras: `Resources.CleanupMin` added to `BufferAfter` for that resource (a laser room needs 20 minutes, a chair 5); the larger rule wins, never the sum of both unless the owner says so.
- The occupied range must fit inside the working interval; a buffer after closing time is allowed only when the service sets `BufferMayPassClosing` (cleaning after the last client).
- Same-day cut-off: a booking whose Cairo local date is today, made at or after `SameDayCutoffMin`, → `400 SAME_DAY_CUTOFF_PASSED`; next-day bookings are unaffected.
- Lead time for preparation (custom cake, ordered parts, lab work) is the same `MinNoticeMin`, set per service, never a hidden calendar rule.
- Staff override: a user with `Booking.OverrideTiming` may book inside the notice or with a shorter buffer, with a reason stored and audited; the constraint still checks the range they chose, so an override never double-books.

### Advanced — adds

- Booking windows: `BookingWindows (ServiceId, OpensRule)` such as "next week opens Sunday 10:00 Cairo"; the instant is computed per week and stored; requests before it → `409 BOOKING_WINDOW_NOT_OPEN`. At opening, slot lists are cached for seconds, requests are rate-limited per customer, and the constraint decides who gets each slot.
- Travel buffers for home visits: the buffer before a booking is the routing time from the staff's previous booking location (`domains/maps/geocoding-distance.md`), computed once at booking and stored, capped at the owner's maximum.
- Changeover matrix: `Changeovers (FromServiceId, ToServiceId, Minutes)` applied when the neighbouring booking is of another type (colour treatment after a haircut needs 15 minutes); evaluated by locking the resource's adjacent bookings in the same transaction.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Booking 10:00–11:00 with 15 min buffer after; another asks 11:00 | Occupied until 11:15: `409 SLOT_TAKEN`; 11:15 is offered |
| Admin raises buffer from 10 to 20 minutes with bookings already made | Existing occupied ranges unchanged; new bookings use 20; old neighbours may sit 10 minutes apart, shown to the owner |
| Notice 24 h, customer books for tomorrow 09:00 at 09:00:01 today | `400 BOOKING_INSIDE_NOTICE`; the check uses the server clock at write time |
| Last client at 21:00 for 60 min, closing 22:00, cleanup 15 min | Allowed only if `BufferMayPassClosing`; otherwise the last start is 20:45 |
| Horizon 30 days on Egypt's DST change night | Horizon counted in Cairo local dates, notice in instants; neither adds 24 h steps |
| Same-day cut-off 12:00, booking for today at 12:00:00 | Rejected; the boundary is "at or after the cut-off", pinned by a test |
| Staff override without the permission, or a body with `BufferAfterMin: 0` | `403` for the override; buffer fields in the body are ignored, values come from the service row |
| Window opens Sunday 10:00, 3,000 customers at 10:00:00 | Slot lists served from a seconds-long cache; per-customer rate limit; each slot won by one insert, the rest get `409 SLOT_TAKEN` with alternatives |
| Booking for another tenant's service id | `404` from the tenant-filtered service lookup before any timing check |
| Data at 100×: 500 resources, 20 bookings each a day, cleanup per resource | Occupied ranges are stored columns, so the gist index answers overlaps without recomputing buffers; services and resources loaded once per request with `inArray` |
| Twice / parallel: two bookings land in each other's buffers at the same time | The exclusion constraint on occupied ranges lets one commit; the other gets `409 SLOT_TAKEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const LocalDate = (At: Date, Zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(At)
const LocalMinutes = (At: Date, Zone: string) => {
  const [H, M] = new Intl.DateTimeFormat("en-GB", { timeZone: Zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(At).split(":").map(Number)
  return H * 60 + M
}
const DaysBetween = (From: string, To: string) => (Date.parse(To) - Date.parse(From)) / 86_400_000

export function CheckTiming(Svc: TServiceTiming, StartsAt: Date, Now: Date, Zone: string, Override: boolean) {
  if (StartsAt <= Now) throw new AppError("BOOKING_IN_PAST", 400)
  if (!Override && StartsAt.getTime() - Now.getTime() < Svc.MinNoticeMin * 60_000) throw new AppError("BOOKING_INSIDE_NOTICE", 400)
  const Today = LocalDate(Now, Zone)
  const Day = LocalDate(StartsAt, Zone)
  if (DaysBetween(Today, Day) > Svc.MaxHorizonDays) throw new AppError("BOOKING_BEYOND_HORIZON", 400)
  if (!Override && Svc.SameDayCutoffMin !== null && Day === Today && LocalMinutes(Now, Zone) >= Svc.SameDayCutoffMin) throw new AppError("SAME_DAY_CUTOFF_PASSED", 400)
}

export function OccupiedRange(Svc: TServiceTiming, CleanupMin: number, StartsAt: Date) {
  const EndsAt = new Date(StartsAt.getTime() + Svc.DurationMin * 60_000)
  const After = Math.max(Svc.BufferAfterMin, CleanupMin)
  return {
    EndsAt,
    OccupiedFrom: new Date(StartsAt.getTime() - Svc.BufferBeforeMin * 60_000),
    OccupiedUntil: new Date(EndsAt.getTime() + After * 60_000),
  }
}
```

Both are pure and are the unit-test targets (notice boundary, cut-off minute, horizon across the DST night). `DaysBetween` subtracts two UTC midnights of local date strings, so it is a whole number on any day. The write path calls `CheckTiming`, then inserts with `OccupiedRange` through the double-booking insert.

## Verify

- [ ] `[M]` A booking starting inside another's buffer fails at the database, not in code.
- [ ] `[M]` Changing a buffer leaves stored occupied ranges unchanged.
- [ ] `[S]` Notice, horizon and same-day cut-off boundaries return the stated codes at the exact minute.
- [ ] `[S]` An override is audited with its reason and still cannot overlap another booking.
- [ ] `[A]` Requests before the window opens get 409; at opening each slot is sold once.

## Pitfalls

- **Buffers applied only when listing slots** → a direct API call books into cleaning time → occupied range in the constraint.
- **Recomputing occupied ranges from today's settings** → old bookings suddenly overlap → snapshot at creation.
- **Notice checked with the browser clock** → bookings inside the notice from a wrong phone clock → server clock.
- **Horizon as `Now + 30 × 24 h`** → off by an hour or a day around DST → local dates.

## Related

`domains/booking/availability.md` · `domains/booking/double-booking.md` · `domains/booking/staff-resources-skills.md` · `backend/data/time-zones.md` · `backend/reliability/rate-limit.md` · `domains/maps/geocoding-distance.md`
