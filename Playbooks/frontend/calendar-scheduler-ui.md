# Calendar and scheduler UI

- **Situation:** a calendar screen in the browser: day, week or month view of appointments, a clinic or salon schedule per doctor or chair, room or court bookings, staff shifts, "drag the appointment to another time", "the appointment shows an hour off", "the week starts on Sunday but we start Saturday", "the month view is slow".
- **Skip when:** the user only picks one date or slot in a form (a date or slot picker, not a calendar screen).
- **Decision:** the URL holds the view and the anchor date as a local date (`?View=week&Date=2026-12-05`); the client asks the server for the visible local-date range and the server turns it into UTC bounds with the tenant zone (`DayBounds`, `backend/data/time-zones.md`); events come back as UTC instants and are drawn in the tenant's zone, never the browser's; reschedule and create are not optimistic: they wait for the server, which re-checks overlap (`409 SLOT_TAKEN`, `domains/booking/double-booking.md`). The project's calendar library, zone rule and codes win over the defaults below; the server-side overlap check, tenant filter and range cap stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One resource, read-mostly, a single zone |
| Standard | Several resources (doctors, rooms), drag to reschedule, staff in other zones, live updates |
| Advanced | Recurring series edits, resource timeline with hundreds of rows, customer-facing booking calendars |

## Rules

### Minimum — always, never cut

- Render times with `Intl.DateTimeFormat` and `timeZone: TenantZone`; never `new Date().getHours()` (browser zone) and never a fixed `+02:00` (Africa/Cairo has DST since 2023).
- All-day items (holidays, leave) are local dates (`2026-12-25`), not instants; they never shift with the viewer's zone.
- Requested ranges are capped: at most 42 days for a month grid, 366 for any list; the server answers `400 VALIDATION_FAILED` beyond that.
- A drop or a resize sends `{ StartsAt, EndsAt, Version }` and the event stays where it was, marked pending, until the server confirms; `409 SLOT_TAKEN` or `409 EDIT_CONFLICT` puts it back with the reason.
- Event titles show only what the viewer's role may see; a customer-facing calendar gets busy blocks, never other customers' names or phones.

### Standard — adds

- First day of the week and weekend days come from the tenant calendar (default Saturday first, Friday off, `backend/data/working-days-holidays-calendar.md`); never hard-code Sunday.
- RTL: time runs top to bottom, days run from the start edge (right in Arabic); use logical properties only (`frontend/rtl-i18n.md`).
- Query key is `[Scope, "Calendar", ResourceIds, From, To]`; `placeholderData` keeps the previous week visible, dimmed, while the next loads; prefetch the next and previous range.
- Show the zone in the header when the viewer's browser zone differs from the tenant's ("times in Cairo time").
- Drag to reschedule snaps to the tenant's slot step (default 15 minutes); out-of-hours drops are greyed, and the server re-checks availability (`domains/booking/availability.md`).
- Keyboard and screen readers: every event is a button whose name includes day, date, time and title in words; an Agenda (list) view shows the same range as a list; drag has a "Change time" dialog alternative.
- Live updates use SSE hints that invalidate the range key (`frontend/realtime-ui.md`).

### Advanced — adds

- Recurring series: edit "this one", "this and following" or "all" through the series endpoint (`domains/booking/recurring.md`); the UI never rewrites occurrences one by one.
- Resource timeline with 100+ resources: virtualise rows and load events per visible resource batch.
- Month cells show at most 3 events and "+N more" from the server's per-day count.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Week that contains the night Cairo clocks change | The day has 23 or 25 hours; events sit at their local wall time from `Intl`; no event moves by an hour |
| Receptionist's laptop set to Dubai, tenant in Cairo | Grid and times in Cairo time with a zone notice; a 10:00 appointment shows 10:00, not 11:00 |
| Appointment from 23:00 to 01:00 | Drawn on both days as one event; clicking either part opens the same record |
| Leave entered as all-day on 2026-12-25 | Shows on the 25th for every viewer in every zone |
| Twice / parallel: two receptionists drag different patients onto the same 10:00 slot | The exclusion constraint lets one win; the other gets `409 SLOT_TAKEN`, its event returns, the range refetches and shows who took it |
| Same appointment edited in two tabs | Second save gets `409 EDIT_CONFLICT` with the current times; no silent overwrite |
| URL edited to `?View=year&Date=2026-13-45`, or the API called directly with `From=2020-01-01&To=2030-01-01` | The client's URL schema falls back to the default week at today; the server answers the oversized range with `400 VALIDATION_FAILED` |
| Attacker reschedules an appointment id of another tenant | `404`; nothing moves and the response does not reveal the id exists |
| Data at 100×: 60 doctors × 40 appointments a day, month view | Server returns per-day counts plus the first 3 events per cell for the 42-day grid, using an index on `(TenantId, ResourceId, StartsAt)`; payload stays under ~200 KB; full events load on "+N more" |
| Drop on a holiday or outside working hours | Target greyed during drag; forced through the API, the server refuses with its availability `409` and the event returns |
| Slow network while dragging | Event shows pending with `aria-busy`; a second drag of the same event is blocked until the first settles |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

import { useQuery, keepPreviousData, useMutation, useQueryClient } from "@tanstack/react-query"

const Day = 86_400_000

export function LocalRange(View: "day" | "week" | "month", Date8601: string, WeekStart: number) {
  const [Y, M, D] = Date8601.split("-").map(Number)
  const Anchor = Date.UTC(Y, M - 1, D)
  const Shift = (Ms: number) => new Date(Ms).toISOString().slice(0, 10)
  if (View === "day") return { From: Shift(Anchor), To: Shift(Anchor + Day) }
  const Base = View === "week" ? Anchor : Date.UTC(Y, M - 1, 1)
  const Back = (new Date(Base).getUTCDay() - WeekStart + 7) % 7
  const Start = Base - Back * Day
  return { From: Shift(Start), To: Shift(Start + (View === "week" ? 7 : 42) * Day) }
}

export function FormatTime(Iso: string, Zone: string, Locale: string) {
  return new Intl.DateTimeFormat(Locale, { timeZone: Zone, hour: "2-digit", minute: "2-digit" }).format(new Date(Iso))
}

export function useCalendar(Scope: TScope, Params: TCalendarParams) {
  const Range = LocalRange(Params.View, Params.Date, Scope.WeekStart)
  return useQuery({
    queryKey: Keys.Calendar(Scope, Params.ResourceIds, Range.From, Range.To),
    queryFn: ({ signal }) => GetEvents({ ...Range, ResourceIds: Params.ResourceIds }, signal),
    placeholderData: keepPreviousData,
  })
}

export function useReschedule(Scope: TScope) {
  const Client = useQueryClient()
  return useMutation({
    mutationFn: (Input: { Id: string; StartsAt: string; EndsAt: string; Version: number }) => PatchAppointment(Input),
    onError: (Error: ApiError) => Toast.Error(RescheduleErrorText(Error.Code)),
    onSettled: () => Client.invalidateQueries({ queryKey: Keys.CalendarAll(Scope) }),
  })
}
```

Plain dates are computed with UTC arithmetic on calendar days, so DST never shifts a day; the server turns `From` and `To` into instants with `DayBounds`. Other stacks: FullCalendar takes `direction="rtl"`, `firstDay={6}` and a named `timeZone` with its Luxon plugin; feed it from the same range query and use `eventDrop` with `info.revert()` on a server error.

## Verify

- [ ] `[M]` With the OS zone set to Asia/Dubai, a 10:00 Cairo appointment shows 10:00.
- [ ] `[M]` Drag onto a taken slot: `409 SLOT_TAKEN`, the event returns, the message names the conflict.
- [ ] `[M]` A customer-facing calendar response contains no other customers' names (network tab).
- [ ] `[S]` The week of the April and October clock change renders without shifted events.
- [ ] `[S]` Every event is reachable by Tab, and the Agenda view lists the same events.
- [ ] `[A]` A month view for 60 resources loads in one request under ~200 KB.

## Pitfalls

- **Browser zone used for display** → staff abroad see wrong times → `Intl` with the tenant zone.
- **Optimistic reschedule** → the patient is told a time the server refused → wait for the server.
- **Fetching all events and filtering in the browser** → slow and leaks data → range query on the server.
- **Week start hard-coded to Sunday** → Egyptian users see a broken week → tenant calendar.
- **All-day stored as midnight UTC** → shows on the previous day in some zones → local date.

## Related

`domains/booking/double-booking.md` · `domains/booking/availability.md` · `domains/booking/recurring.md` · `backend/data/time-zones.md` · `backend/data/working-days-holidays-calendar.md` · `frontend/rtl-i18n.md` · `frontend/realtime-ui.md`
