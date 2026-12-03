# SLA timers in business hours

- **Situation:** "first response within 4 working hours", "resolve within 2 business days", timers that pause while waiting on the customer, Friday and official holidays not counted, priority changed mid-way, "the SLA report says breached but the ticket screen says on time", "الوقت بيتحسب في الاجازة".
- **Skip when:** the deadline is plain wall-clock time with no pauses (store `DueAt = StartedAt + interval`). Ticket-specific rules (which reply stops first response) live in `domains/support/helpdesk-tickets.md` and `domains/real-estate/maintenance-requests.md`; this file is the shared clock they use. Acting on a due time (reminders, escalation): `backend/workflows/reminders-escalations.md`.
- **Decision:** each measured target is an `SlaClocks` row per record and metric holding `StartedAt`, `TargetMinutes`, `PausedBusinessMinutes`, `PausedAt`, `DueAt`, `StoppedAt` and `BreachedAt`; `DueAt` is always `AddBusinessMinutes(StartedAt, TargetMinutes + PausedBusinessMinutes)` computed by one calendar module in the tenant zone and stored at each event (start, pause, resume, priority change), never recomputed on read. Names, defaults and codes apply when the project has none; the owner's calendar and targets win. Tenant filter, guarded updates and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One target per record, 24/7 clock, no pauses |
| Standard | Working hours and holidays, pause states, priority-based targets, breach marking |
| Advanced | Several calendars per tenant (per team or region), per-customer contracts, penalty reports |

## Rules

### Minimum — always, never cut

- Due times are stored instants; reports, lists and the record screen read the same stored `DueAt`, `StoppedAt` and `BreachedAt`.
- Policies are rows (`SlaPolicies(TenantId, EntityType, Metric, Priority, TargetMinutes, CalendarId)`); `TargetMinutes` is an integer from 1 to 43,200, validated at the edge.
- A breach is a fact set once by a guarded update (`WHERE "BreachedAt" IS NULL AND "StoppedAt" IS NULL AND "PausedAt" IS NULL AND "DueAt" <= now()`); met-late is `StoppedAt > DueAt`, computed from stored columns.
- One clock source per operation (`backend/data/time-zones.md`): the event's `Now` is passed into the calendar math and the update.
- `SlaClocks(TenantId, Id, EntityType, EntityId, Metric, Cycle default 1, PolicyId, CalendarId, StartedAt, TargetMinutes, PausedBusinessMinutes, PausedAt, DueAt, StoppedAt, BreachedAt)`, unique `(TenantId, EntityType, EntityId, Metric, Cycle)` plus a partial unique `(TenantId, EntityType, EntityId, Metric) WHERE "StoppedAt" IS NULL`; domain files add their own columns (`StopVerified` in `domains/field-service/sla-response-times.md`) and never rename these.

### Standard — adds

- The calendar is tenant data in the tables of `backend/data/working-days-holidays-calendar.md`: `WorkCalendars(Id, TenantId, Name, Zone)` (the zone comes from this row; new calendars default to `Africa/Cairo`, weekend Friday and Saturday), `WorkingHours(CalendarId, Weekday, Open, Close)` as local `time`, `Holidays(CalendarId, Day, IsProvisional)`, `ExtraWorkingDays(CalendarId, Day)`. A holiday is off (provisional ones too), else an extra working day is open with the hours of the calendar's first working weekday, else the weekday rule. Official holidays change yearly and some are announced late: the tenant admin edits them; never a list in code.
- A record created outside working hours starts counting at the next opening.
- Pause only in the statuses the policy names (default: waiting on the customer). Pausing stores `PausedAt`; resuming adds `BusinessMinutesBetween(PausedAt, Now)` to `PausedBusinessMinutes` and recomputes `DueAt`.
- A priority change takes the new `TargetMinutes` from the policy and recomputes `DueAt` from the original `StartedAt` plus pauses; an already set `BreachedAt` stays (history is not rewritten).
- Calendar or holiday edits apply to clocks started afterwards; running clocks keep their `DueAt` unless an admin runs an explicit, audited "recompute open clocks" action.
- Working-hour math converts each local day's opening and closing through the zone, so a DST day still has the stated local hours.
- The calendar is loaded once per tenant and cached; math walks day by day, never minute by minute.

### Advanced — adds

- Calendar per team or region; the policy picks the calendar, the clock stores `CalendarId` used.
- Contract SLAs per customer override the tenant default; monthly compliance from stored clocks (`backend/reporting/report-definitions.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ticket at Thursday 15:00, hours Sun–Thu 09:00–17:00, target 4 business hours | `DueAt` = Sunday 11:00 Cairo: 2 hours Thursday, 2 hours Sunday |
| Ticket created Friday 10:00 (weekend), target 60 minutes | Clock starts Sunday 09:00; `DueAt` Sunday 10:00 |
| The Sunday is an official holiday added before the ticket was created | Skipped; `DueAt` Monday 10:00 |
| Holiday added after the ticket was created | Stored `DueAt` unchanged; only an audited recompute action moves it |
| Paused Monday 16:00 to Tuesday 10:00 (waiting on customer) | 2 business hours added to `PausedBusinessMinutes` (16:00–17:00 and 09:00–10:00); `DueAt` moves by exactly that |
| Priority raised from Normal (16 h) to Urgent (4 h) after 5 business hours | `DueAt` = `StartedAt` + 4 h + pauses, already past: breach job marks it at its next run |
| Pause requested when already breached | Pause recorded; `BreachedAt` stays set; the record stays in the breached report |
| `TargetMinutes` of 0, negative or 10 million in a policy | `400 VALIDATION_FAILED`; nothing saved |
| Calendar saved with no working day | `400 VALIDATION_FAILED`; the math never loops on an empty week |
| Clock read for a record of another tenant | `404`; clocks are loaded through the record with the tenant filter |
| Data at 100×: 3M open clocks, breach job every minute | Partial index `("DueAt") WHERE "StoppedAt" IS NULL AND "PausedAt" IS NULL AND "BreachedAt" IS NULL`; one guarded `UPDATE … WHERE "Id" IN (SELECT "Id" … ORDER BY "DueAt" LIMIT 1000 FOR UPDATE SKIP LOCKED) RETURNING` per run (PostgreSQL `UPDATE` has no `LIMIT`); no calendar math in the job |
| Twice / parallel: resume and a priority change at the same moment | Both lock the clock row (`FOR UPDATE`) and recompute `DueAt` from stored fields; the result is the same in either order |

## Example — Standard, Bun + Drizzle

```ts
type THours = { Open: string; Close: string }
type TCalendar = { Zone: string; Always: boolean; Hours: Record<number, THours>; ExtraHours: THours; Holidays: Set<string>; Extra: Set<string> }

const LocalDay = (At: Date, Zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(At)
const NextDay = (Day: string) => new Date(Date.parse(`${Day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

function OffsetMs(At: Date, Zone: string) {
  const P = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: Zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(At).map((X) => [X.type, X.value]))
  return Date.UTC(+P.year, +P.month - 1, +P.day, +P.hour, +P.minute, +P.second) - At.getTime()
}

function LocalToMs(Day: string, Time: string, Zone: string) {
  const Naive = Date.parse(`${Day}T${Time.slice(0, 5)}:00Z`)
  return Naive - OffsetMs(new Date(Naive - OffsetMs(new Date(Naive), Zone)), Zone)
}

function Window(Cal: TCalendar, Day: string) {
  if (Cal.Holidays.has(Day)) return null
  const H = Cal.Extra.has(Day) ? Cal.ExtraHours : Cal.Hours[new Date(`${Day}T00:00:00Z`).getUTCDay()]
  if (!H) return null
  return { Open: LocalToMs(Day, H.Open, Cal.Zone), Close: LocalToMs(Day, H.Close, Cal.Zone) }
}

export function AddBusinessMinutes(Cal: TCalendar, From: Date, Minutes: number) {
  if (Cal.Always) return new Date(From.getTime() + Minutes * 60_000)
  let Left = Minutes * 60_000
  let Day = LocalDay(From, Cal.Zone)
  for (let I = 0; I < 3_660; I++, Day = NextDay(Day)) {
    const W = Window(Cal, Day)
    if (!W) continue
    const Start = Math.max(W.Open, From.getTime())
    if (W.Close <= Start) continue
    if (Start + Left <= W.Close) return new Date(Start + Left)
    Left -= W.Close - Start
  }
  throw new Error("SLA calendar has no working time")
}

export function BusinessMinutesBetween(Cal: TCalendar, A: Date, B: Date) {
  if (Cal.Always) return Math.max(0, Math.floor((B.getTime() - A.getTime()) / 60_000))
  let Total = 0
  for (let Day = LocalDay(A, Cal.Zone); Day <= LocalDay(B, Cal.Zone); Day = NextDay(Day)) {
    const W = Window(Cal, Day)
    if (W) Total += Math.max(0, Math.min(W.Close, B.getTime()) - Math.max(W.Open, A.getTime()))
  }
  return Math.floor(Total / 60_000)
}

export async function ResumeClock(Tx: TTx, TenantId: string, ClockId: string, Cal: TCalendar, Now: Date) {
  const [C] = await Tx.select().from(SlaClocks)
    .where(and(eq(SlaClocks.TenantId, TenantId), eq(SlaClocks.Id, ClockId))).for("update")
  if (!C) throw new AppError("SLA_CLOCK_NOT_FOUND", 404)
  if (!C.PausedAt || C.StoppedAt) return C
  const Paused = C.PausedBusinessMinutes + BusinessMinutesBetween(Cal, C.PausedAt, Now)
  const DueAt = AddBusinessMinutes(Cal, C.StartedAt, C.TargetMinutes + Paused)
  const [Row] = await Tx.update(SlaClocks).set({ PausedAt: null, PausedBusinessMinutes: Paused, DueAt })
    .where(and(eq(SlaClocks.TenantId, TenantId), eq(SlaClocks.Id, ClockId))).returning()
  return Row
}
```

A 24/7 calendar is the `Always` flag; a single round-the-clock day inside a weekly calendar is stored as `00:00`–`23:59` (one minute lost per day, stated to the owner), since `24:00` is not a valid `time` for the parser. Calendar save validates `Open < Close` as `HH:MM`, at least one working weekday, and holidays as `YYYY-MM-DD`. A local opening time inside the spring DST gap resolves forward by the two-pass offset; tests pin the last Friday of April in Cairo. Resuming an already running clock returns it unchanged, so a duplicate resume is a no-op. `Time.slice(0, 5)` accepts both `HH:MM` and the `HH:MM:SS` a PostgreSQL `time` column returns. A project that already stores `ResponseDueAt` / `ResolveDueAt` on the record (`domains/real-estate/maintenance-requests.md`) keeps that layout: each column is one clock, and shifting it by the paused business minutes gives the same instant as recomputing from `StartedAt`.

Other stacks: the same pure calendar functions; Luxon or `Temporal` (where available) replace `OffsetMs` for zone conversion.

## Verify

- [ ] `[M]` The ticket screen, the list and the SLA report show the same due time for one record.
- [ ] `[S]` Unit tests: Thursday 15:00 + 4 h = Sunday 11:00; Friday start; a holiday; a pause across a night; the DST change days in April and October.
- [ ] `[S]` Adding a holiday leaves open clocks unchanged until the recompute action.
- [ ] `[S]` The breach job marks a clock once; running it twice changes nothing.
- [ ] `[A]` Two calendars for two teams give different `DueAt` for the same start.

## Pitfalls

- **SLA computed on read with `now()`** → screen and report disagree, history changes when the calendar does → stored `DueAt` and `BreachedAt`.
- **Business time as `(Due - Start) × 8/24`** → weekends and holidays wrong → day-by-day calendar walk.
- **Working hours stored as UTC times** → off by an hour after a DST change → local `time` plus zone.
- **Pause implemented by moving `StartedAt`** → priority changes and reports lose the real start → `PausedBusinessMinutes`.

## Related

`backend/workflows/reminders-escalations.md` · `domains/support/helpdesk-tickets.md` · `domains/real-estate/maintenance-requests.md` · `backend/data/working-days-holidays-calendar.md` · `backend/data/time-zones.md` · `backend/workflows/state-machines.md`
