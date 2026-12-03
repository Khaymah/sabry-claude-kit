# Working days and holiday calendar

- **Situation:** "due in 5 working days", "deliver within 3 business days", Friday (and Saturday) off, official Egyptian holidays, Eid dates that are only announced days before, a holiday moved to Thursday by decree, a Saturday made a working day, branches with different days off, "الاجازة اتحسبت يوم شغل", next year's holidays not entered yet.
- **Skip when:** the deadline is in working hours or minutes (SLA clocks): `backend/workflows/sla-timers.md`, which uses the same tables and adds hours. Free slots for appointments: `domains/booking/availability.md`. Leave day counts and overtime categories build on this file: `domains/hr/leave-balances.md`, `domains/hr/overtime.md`.
- **Decision:** one tenant calendar (weekly working days, dated `Holidays` rows, dated `ExtraWorkingDays` rows, and a zone; per branch only when branches differ) is the only source of "working day", read through one module (`IsWorkingDay`, `AddWorkingDays`, `WorkingDaysBetween`) that works on local dates in the tenant's zone; holidays are data the tenant admin confirms each year, lunar ones marked provisional until announced; a deadline computed from the calendar is stored on the record when created and moves later only through an explicit, audited recompute. Counting conventions are defaults when the project or owner has its own; holiday dates are never constants in code.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any "N working days" rule: weekly days off plus holiday rows, one module |
| Standard | Several features use deadlines: stored due dates, provisional holidays, yearly setup reminder, recompute action |
| Advanced | Calendars per branch or team, a platform template calendar tenants copy, half days |

## Rules

### Minimum — always, never cut

- Tables, shared with `sla-timers.md`: `WorkCalendars(Id, TenantId, Name, Zone)`, `WorkingHours(CalendarId, Weekday, Open, Close)` (`Weekday` 0 = Sunday … 6 = Saturday; a weekday without a row is a day off), `Holidays(CalendarId, Day date, Name, IsProvisional)` unique `(CalendarId, Day)`, `ExtraWorkingDays(CalendarId, Day date, Name)` unique `(CalendarId, Day)`.
- Precedence for one date: `Holidays` row → off; else `ExtraWorkingDays` row → working; else the weekday rule.
- Dates are local calendar `date`s in the calendar's zone (default `Africa/Cairo`); "today" is `LocalToday(Zone)`, never the server's UTC date (`backend/data/time-zones.md`).
- Default counting: the start day is not counted; "within 5 working days" of a request made Sunday ends at the close of the 5th working day after it; a request made after the cut-off (default none) or on a day off starts counting from the next working day. The convention is shown next to every deadline.
- The calendar math loads the range's holidays and extra days in one query and computes in memory; it is bounded (at most 366 working days added, at most 3,660 days scanned) and a calendar with no working weekday is refused at save (`400 VALIDATION_FAILED`).
- A deadline used for money or penalties (`DueOn`, `RespondBy`) is stored on the record when it is set, never recomputed on read.

### Standard — adds

- Egyptian context (values as known in 2026, never constants: the tenant admin confirms them yearly and the owner's lawyer or HR adviser confirms the official list): private businesses usually rest on Friday, many offices and banks on Friday and Saturday; official holidays include fixed dates (7 January, 25 January, 25 April, 1 May, 30 June, 23 July, 6 October), lunar Islamic holidays (Eid al-Fitr, Eid al-Adha with Arafat day, Islamic New Year, the Prophet's Birthday) and Sham El-Nessim; the government often moves a fixed holiday to Thursday or Sunday by decree, sometimes days ahead, and banks follow Central Bank announcements that can differ.
- Lunar holidays are entered with `IsProvisional = true` from the expected dates and confirmed when announced; deadlines computed over a provisional day say so (`CalendarProvisional: true`). Provisional days count as days off by default; legal and statutory deadlines count them as working days (the earlier, safe date).
- A job in November reminds tenant admins to confirm next year's holidays; computing into a year with no confirmed holidays still works from the weekly rule and returns `CalendarIncomplete: true`.
- Calendar edits never silently move stored deadlines. The admin sees the records affected (deadlines inside the edited range) and may run an audited recompute that, by default, only extends deadlines (a newly added holiday) and never shortens a deadline already communicated.
- Calendars are cached per tenant in memory with `NOTIFY` invalidation (`architecture/configuration-strategy.md`); a request never queries holidays day by day.

### Advanced — adds

- Branch or team calendars: the record stores the `CalendarId` used; branch-less records use the tenant default.
- A platform template ("Egypt official") maintained by staff; tenants copy it into their own calendar and edit freely; template changes are offered to tenants, never pushed into their rows.
- Half days (Ramadan hours, eve of Eid) belong to `WorkingHours` overrides used by hour-based math; day-level math counts them as working days unless the owner says otherwise.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Request Thursday, "2 working days", weekend Friday–Saturday | Due Monday (Sunday 1, Monday 2), end of day Cairo |
| Request made on Friday (day off), "1 working day" | The start day is not counted and Saturday is off, so day 1 is Sunday: due at Sunday's close |
| A holiday falls inside the range | Skipped; due date moves one working day later |
| Government moves the 6 October holiday (a Tuesday in 2026) to Thursday 8 October | Admin moves the `Holidays` row; stored deadlines unchanged; the affected-records list shows what an extend-only recompute would move |
| Eid al-Adha entered for 26–29 May (provisional), announced as 27–30 May | Rows updated and confirmed; deadlines created meanwhile carried `CalendarProvisional: true`; extend-only recompute offered |
| Statutory deadline with a provisional Eid day inside the range | Computed with `ProvisionalAs: "WorkingDay"`: the earlier date, `Provisional: true`; confirmed holiday later → extend-only recompute offered |
| Saturday declared a working day to compensate a bridge holiday | `ExtraWorkingDays` row; that Saturday counts |
| Calendar saved with every weekday off | `400 VALIDATION_FAILED`, `Details: [{ Field: "WorkingHours", Code: "no_working_day" }]`; the math never loops |
| `AddWorkingDays` with N = 10,000 or a negative N | `400 VALIDATION_FAILED` (`N` 0–366) at the edge |
| Another tenant's `CalendarId` on a branch or in a query | Loaded with `TenantId` → `404 CALENDAR_NOT_FOUND` |
| Request at 23:30 Cairo on Thursday (21:30 UTC) | Local date is Thursday: the same result as at noon; never counted from the UTC date |
| Data at 100×: due dates for 50,000 imported tickets | Calendar loaded once from cache; holidays in the span read in one query; pure in-memory computation (50,000 due dates of 5 working days took 0.3 s in Bun) |
| Twice / parallel: two admins add the same holiday | Unique `(CalendarId, Day)`; the second gets `409 HOLIDAY_EXISTS` or, with the same name, `200` unchanged |

## Example — Standard, Bun + Drizzle

```ts
export type TDayCalendar = { Zone: string; WorkingWeekdays: Set<number>; Holidays: Map<string, boolean>; Extra: Set<string> }
export type TProvisionalAs = "DayOff" | "WorkingDay"

const NextDay = (Day: string) => new Date(Date.parse(`${Day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

export function IsWorkingDay(Cal: TDayCalendar, Day: string, ProvisionalAs: TProvisionalAs = "DayOff") {
  const Holiday = Cal.Holidays.get(Day)
  if (Holiday === false || (Holiday === true && ProvisionalAs === "DayOff")) return false
  if (Cal.Extra.has(Day)) return true
  return Cal.WorkingWeekdays.has(new Date(`${Day}T00:00:00Z`).getUTCDay())
}

export function AddWorkingDays(Cal: TDayCalendar, Start: string, N: number, ProvisionalAs: TProvisionalAs = "DayOff") {
  if (!Number.isInteger(N) || N < 0 || N > 366) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Days", Code: "out_of_range", Params: { Min: 0, Max: 366 } }])
  let Day = Start
  let Left = N
  let Provisional = false
  for (let Scanned = 0; Left > 0; Scanned++) {
    if (Scanned > 3_660) throw new AppError("CALENDAR_HAS_NO_WORKING_DAYS", 409)
    Day = NextDay(Day)
    if (Cal.Holidays.get(Day) === true) Provisional = true
    if (IsWorkingDay(Cal, Day, ProvisionalAs)) Left--
  }
  return { DueOn: Day, Provisional }
}

export async function LoadDayCalendar(TenantId: string, CalendarId: string, From: string, To: string): Promise<TDayCalendar> {
  const [Cal] = await db.select({ Zone: WorkCalendars.Zone }).from(WorkCalendars)
    .where(and(eq(WorkCalendars.TenantId, TenantId), eq(WorkCalendars.Id, CalendarId))).limit(1)
  if (!Cal) throw new AppError("CALENDAR_NOT_FOUND", 404)
  const [Hours, Off, Extra] = await Promise.all([
    db.select({ Weekday: WorkingHours.Weekday }).from(WorkingHours).where(eq(WorkingHours.CalendarId, CalendarId)),
    db.select({ Day: Holidays.Day, IsProvisional: Holidays.IsProvisional }).from(Holidays)
      .where(and(eq(Holidays.CalendarId, CalendarId), gte(Holidays.Day, From), lte(Holidays.Day, To))),
    db.select({ Day: ExtraWorkingDays.Day }).from(ExtraWorkingDays)
      .where(and(eq(ExtraWorkingDays.CalendarId, CalendarId), gte(ExtraWorkingDays.Day, From), lte(ExtraWorkingDays.Day, To))),
  ])
  return { Zone: Cal.Zone, WorkingWeekdays: new Set(Hours.map((H) => H.Weekday)), Holidays: new Map(Off.map((H) => [H.Day, H.IsProvisional])), Extra: new Set(Extra.map((E) => E.Day)) }
}
```

The calendar row is checked with `TenantId` first, so the child queries by `CalendarId` only ever read the caller's calendar; in production `LoadDayCalendar` sits behind the per-tenant cache. `From`–`To` spans the start plus N working days with margin (default start + 2 × N + 30 days, at most 3,660). `Holidays.Day` is a `date` column in string mode, so `YYYY-MM-DD` comparisons follow date order. `DueOn` is stored on the record with the `CalendarId` used. `LocalToday` comes from `backend/data/time-zones.md`. `ProvisionalAs` defaults to `"DayOff"` (the later date, safe for a promise to a customer); statutory and legal deadlines pass `"WorkingDay"`, so an unconfirmed holiday never pushes a filing past the real deadline.

Other stacks: `date-holidays` style libraries ship Egyptian holidays but the lunar and decreed dates still need the owner's yearly confirmation; use them only to pre-fill the provisional rows.

## Verify

- [ ] `[M]` `grep -rn "Friday\|getDay() === 5\|'2026-" src/` finds no hardcoded days off or holiday dates.
- [ ] `[M]` Thursday + 2 working days (Friday–Saturday weekend) = Monday (test), and a holiday inside the range moves it by one.
- [ ] `[S]` Adding a holiday leaves stored deadlines unchanged until the recompute action runs, which only extends.
- [ ] `[S]` A deadline over a provisional holiday returns `Provisional: true`.
- [ ] `[A]` A branch with a Saturday-working calendar gets different due dates from the head office for the same request.

## Pitfalls

- **Holiday list in code** → wrong every lunar year and after every decree → `Holidays` rows confirmed yearly.
- **`new Date().getDay()` on the server** → UTC date and server zone, off by one at night → local date in the tenant zone.
- **Recomputing due dates on read** → a promised deadline changes after a calendar edit → stored `DueOn`, audited recompute.

## Related

`backend/workflows/sla-timers.md` · `backend/data/time-zones.md` · `domains/booking/availability.md` · `domains/hr/leave-balances.md` · `backend/workflows/scheduled-jobs.md`
