# Event listings and RSVPs

- **Situation:** a "what's on" calendar on a city guide, community, university or venue site: event pages, "today", "this weekend", "near me", recurring events (every Thursday night), free RSVP with a capacity, cancelled or postponed events, "add to calendar", user-submitted events; "the event shows on the wrong day", "it says Saturday but it's Friday night", "people RSVP'd to a cancelled event", "the weekend filter shows Sunday".
- **Skip when:** paid tickets, tiers and seat maps (`domains/booking/events-ticketing-seats.md`); booking appointments or rooms (`domains/booking/availability.md`); classes with enrolment (`domains/education/enrollment.md`).
- **Decision:** an event stores UTC instants plus its own IANA zone, and its pages show times in that zone; recurring events keep the `RRULE` in the event zone on a series row and materialise `EventOccurrences` for a rolling 12-month horizon, each with its own status and RSVP count; discovery filters ("today", "this weekend", "upcoming") are computed from the tenant zone and the tenant's weekend days (Friday and Saturday in Egypt) with `DayBounds`, and match by overlap (`StartsAt < RangeEnd AND EndsAt > RangeStart`) so ongoing events stay listed; a free RSVP is a row unique per `(TenantId, OccurrenceId, UserId)` plus a conditional increment under capacity. Horizons, limits and codes are defaults when the project has none; the owner's rules win. Tenant filter, zone-correct dates, atomic capacity and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A list of one-off events with dates and places |
| Standard | Recurring events, RSVPs with capacity, cancellations and reschedules with notifications, calendar files, submissions |
| Advanced | City-scale listings: geo search, organiser accounts, imports from feeds, waitlists |

## Rules

### Minimum — always, never cut

- `Events(Id, TenantId, Title, StartsAt, EndsAt, TimeZone, IsAllDay, StartDate, EndDate, Venue, IsOnline, Status, PublishedAt)`; `TimeZone` validated against `Intl.supportedValuesOf("timeZone")`; all-day events store local dates (`date`), never midnight instants.
- Validation at the edge: `EndsAt > StartsAt`, duration at most 30 days, start no more than 2 years ahead; title 3–150 characters; violations → `400 VALIDATION_FAILED`.
- The editor's local time is converted with the event's zone (DST-aware, `backend/data/time-zones.md`); a local time inside the spring-forward gap is shown back to the editor as the instant the zone database gives before saving.
- Pages, cards, emails and calendar files show the time in the event's zone with its abbreviation; online events also show the viewer's local time as a hint.
- Public lists filter by tenant, `Status <> 'Draft'`, published, and overlap with the requested range; ranges are at most 366 days; lists are keyset-paged on `(StartsAt, Id)`.
- Past events keep their page (marked "ended") and leave "upcoming" lists once `EndsAt <= now()`.

### Standard — adds

- Recurring: `EventSeries(Rule, LocalStartTime, DurationMinutes, TimeZone)` expanded by a job into `EventOccurrences` for the next 12 months (at most 500), unique `(TenantId, SeriesId, OccurrenceDate)`; a daily job extends the horizon; editing the rule regenerates future occurrences without RSVPs and keeps those with RSVPs, flagging them for the organiser (`domains/booking/recurring.md` for the split rules).
- Weekend: the tenant's `WeekendDays` (default Friday and Saturday for Egypt) decide "this weekend": from now if today is a weekend day, else from the next weekend's first day; range end = start of the day after the last weekend day, from `DayBounds` in the tenant zone.
- RSVP: `EventRsvps(TenantId, OccurrenceId, UserId, CreatedAt)` unique on the last three; the count moves by `UPDATE … SET "RsvpCount" = "RsvpCount" + 1 WHERE "RsvpCount" < "Capacity" AND "Status" = 'Scheduled' AND "EndsAt" > now()`; no row → `409 EVENT_FULL` or `409 EVENT_NOT_OPEN`; cancelling an RSVP decrements by `RETURNING`.
- Status changes: `Cancelled`, `Postponed` (no new date), `Rescheduled` (new instants, `PreviousStartsAt` kept); each change bumps `Version` and notifies RSVP holders once per version (`DedupeKey = Event:<OccurrenceId>:V<Version>:<UserId>`); a cancelled or postponed occurrence refuses RSVPs.
- Calendar files: `.ics` with a stable `UID` (`<OccurrenceId>@<SiteHost>`), `SEQUENCE` = `Version`, `DTSTART` with `TZID` and a `VTIMEZONE`; a personal feed per user by hashed token, revocable.
- JSON-LD `Event` with `eventStatus` (`EventScheduled`, `EventCancelled`, `EventPostponed`, `EventRescheduled` plus `previousStartDate`), `eventAttendanceMode`, `location`, ISO dates with the zone offset (`frontend/seo-technical.md`).
- User-submitted events are held for review before publishing (`domains/marketplace/listing-moderation.md`), with descriptions sanitised (`security/xss-user-content.md`) and links and phone numbers checked; organisers edit only their own events.

### Advanced — adds

- "Near me": `geography` points with a GiST index and a radius capped at 50 km (`backend/data/geo-postgis.md`); the user's location is used for the query only and never stored.
- Waitlist when full, promoted in order on cancellation (`domains/booking/waitlists.md`).
- Imported feeds (ICS from venues) deduplicated by source `UID` per connection; edits upstream update, never duplicate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Concert Thursday 23:00 to Friday 02:00 Cairo | Listed under Thursday and in "this weekend" (it overlaps Friday); page shows "Thu 23:00 – Fri 02:00 (EET)" |
| "This weekend" asked on a Saturday at 15:00 | Range from now to the start of Sunday in Cairo; Friday's finished events excluded |
| Weekly Thursday 20:00 series across the end of Cairo summer time (late October) | Every occurrence stays at 20:00 local; the UTC instant shifts by an hour after the change |
| All-day festival 2026-12-10 to 2026-12-12 | Stored as dates; shown on those three days in every zone, never shifted to the 9th |
| Last seat: two users RSVP at the same moment | The conditional increment lets one through; the other gets `409 EVENT_FULL` and no RSVP row |
| Same user RSVPs twice (double click) | Unique key: one row, count +1 once, second request `200` |
| Event rescheduled from Friday to next Friday | `Version` +1, one notification per RSVP holder, `.ics` keeps the `UID` and raises `SEQUENCE` so calendars move the entry |
| RSVP on a cancelled occurrence or an ended event | `409 EVENT_NOT_OPEN` |
| Attacker submits `EndsAt` before `StartsAt`, a 10-year range, or zone `"Mars/Base"` | `400 VALIDATION_FAILED` with the field |
| Attacker RSVPs to another tenant's occurrence id | `404 EVENT_NOT_FOUND`; no row |
| Data at 100×: 200k events, 2M occurrences, "today" on the home page | Index `(TenantId, StartsAt, Id)` plus `EndsAt` filter on occurrences; range limited by the overlap rule with a 30-day maximum duration so the scan starts at `StartsAt > RangeStart − 30 days`; cached 60 s per tenant |
| Twice / parallel: the horizon job runs twice | Unique `(TenantId, SeriesId, OccurrenceDate)`: inserts conflict and do nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
const AddDays = (Day: string, N: number) => new Date(Date.parse(`${Day}T00:00:00Z`) + N * 86_400_000).toISOString().slice(0, 10)

export function WeekendRange(Today: string, WeekendDays: number[]) {
  const Dow = new Date(`${Today}T00:00:00Z`).getUTCDay()
  const Sorted = WeekendDays.toSorted((A, B) => ((A - Dow + 7) % 7) - ((B - Dow + 7) % 7))
  const InWeekend = WeekendDays.includes(Dow)
  const First = InWeekend ? Today : AddDays(Today, (Sorted[0] - Dow + 7) % 7)
  let Last = First
  while (WeekendDays.includes(new Date(`${AddDays(Last, 1)}T00:00:00Z`).getUTCDay())) Last = AddDays(Last, 1)
  return { FromDay: First, ToDayExclusive: AddDays(Last, 1), FromNow: InWeekend }
}

export async function Rsvp(Ctx: TCtx, OccurrenceId: string) {
  return Db.transaction(async (Tx) => {
    const [Occ] = await Tx.select({ Id: EventOccurrences.Id }).from(EventOccurrences)
      .where(and(eq(EventOccurrences.TenantId, Ctx.TenantId), eq(EventOccurrences.Id, OccurrenceId), isNotNull(EventOccurrences.PublishedAt)))
    if (!Occ) throw new AppError("EVENT_NOT_FOUND", 404)
    const [Row] = await Tx.insert(EventRsvps).values({ TenantId: Ctx.TenantId, OccurrenceId, UserId: Ctx.UserId })
      .onConflictDoNothing({ target: [EventRsvps.TenantId, EventRsvps.OccurrenceId, EventRsvps.UserId] }).returning({ UserId: EventRsvps.UserId })
    if (!Row) return { Status: "Going" as const }
    const [Taken] = await Tx.update(EventOccurrences).set({ RsvpCount: sql`${EventOccurrences.RsvpCount} + 1` })
      .where(and(eq(EventOccurrences.TenantId, Ctx.TenantId), eq(EventOccurrences.Id, OccurrenceId), eq(EventOccurrences.Status, "Scheduled"),
        gt(EventOccurrences.EndsAt, sql`now()`), lt(EventOccurrences.RsvpCount, EventOccurrences.Capacity)))
      .returning({ Status: EventOccurrences.Status })
    if (Taken) return { Status: "Going" as const }
    const [State] = await Tx.select({ Open: sql<boolean>`${EventOccurrences.Status} = 'Scheduled' AND ${EventOccurrences.EndsAt} > now()` })
      .from(EventOccurrences).where(and(eq(EventOccurrences.TenantId, Ctx.TenantId), eq(EventOccurrences.Id, OccurrenceId)))
    throw new AppError(State?.Open ? "EVENT_FULL" : "EVENT_NOT_OPEN", 409)
  })
}
```

`WeekendRange` takes today's date in the tenant zone and returns day strings; the query turns them into instants with `DayBounds(FromDay, Zone).Start` (or `now()` when `FromNow`) and `DayBounds(ToDayExclusive, Zone).Start`, then filters `StartsAt < End AND EndsAt > Start`. For Egypt (`[5, 6]`) on a Wednesday it returns Friday to Sunday; for a Saturday it returns Saturday from now to Sunday. The thrown error rolls the RSVP row back, so a full event leaves no orphan RSVP. Unlimited events store `Capacity` as a large sentinel or the condition is skipped when it is null.

Other stacks: `rrule` (npm) expands with `tzid` support; check DST handling with a test across the Cairo change dates before trusting it.

## Verify

- [ ] `[M]` An event at 00:30 Cairo on 5 December appears under 5 December, not the 4th.
- [ ] `[M]` An all-day event keeps its dates for a viewer in another zone.
- [ ] `[S]` `WeekendRange("2026-12-02", [5, 6])` gives `2026-12-04` to `2026-12-06`; on `2026-12-05` it gives `2026-12-05` to `2026-12-06` from now.
- [ ] `[S]` 50 parallel RSVPs for 10 places create 10 RSVPs and 40 `409 EVENT_FULL`.
- [ ] `[S]` A reschedule produces one notification per RSVP and an `.ics` with the same `UID` and a higher `SEQUENCE`.
- [ ] `[A]` "Near me" with a 500 km radius is capped at 50 km.

## Pitfalls

- **Weekend hard-coded as Saturday–Sunday** → Egyptian users see the wrong days → tenant `WeekendDays`.
- **Filtering upcoming by `StartsAt > now()`** → events in progress vanish → overlap with `EndsAt > now()`.
- **Expanding a recurring rule in UTC** → occurrences jump an hour at DST changes → expand in the event zone.
- **New `UID` on every change in `.ics`** → duplicate entries in attendees' calendars → stable `UID`, raised `SEQUENCE`.

## Related

`domains/booking/events-ticketing-seats.md` · `domains/booking/recurring.md` · `domains/booking/waitlists.md` · `domains/booking/calendar-sync.md` · `backend/data/time-zones.md` · `backend/data/geo-postgis.md` · `frontend/seo-technical.md` · `domains/marketplace/listing-moderation.md`
