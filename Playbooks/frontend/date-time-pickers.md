# Date and time pickers

- **Situation:** a date field (due date, birth date, contract start), a date range filter for a report, a date-and-time field (delivery slot, meeting time), "the date saves one day earlier", "the time is off by an hour", "the calendar starts on Sunday but we start Saturday", Arabic month names and digits, typing a date instead of clicking.
- **Skip when:** the screen is a full calendar of events (`frontend/calendar-scheduler-ui.md`) or picking a bookable slot that the server computes (`domains/booking/availability.md`): the server lists the slots and the UI only chooses one.
- **Decision:** a date-only value is a `YYYY-MM-DD` string from the input to the database `date` column and back, never a JavaScript `Date` converted with `toISOString()`; a date-and-time is picked as a local date plus `HH:mm` in the tenant's zone and turned into a UTC instant once, on the server, by the same function that applies the zone rule (`backend/data/time-zones.md`). The picker is the native input at Minimum and `react-day-picker` (shadcn `Calendar`) with `dir`, `ar-EG` locale and the tenant's week start at Standard; typing is always allowed. The project's picker component, week start and display format win over the defaults below; server validation of dates and ranges stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Native `<input type="date">` / `type="time"`, date-only strings, server validation |
| Standard | Styled picker with RTL, Arabic locale, week start, presets for ranges, typed entry with Arabic digits |
| Advanced | Hijri display, several tenant zones, recurring patterns, per-branch working days |

## Rules

### Minimum — always, never cut

- Date-only fields send and receive `YYYY-MM-DD`. Build the string from local calendar fields (`format(Day, "yyyy-MM-dd")`), never `Day.toISOString().slice(0, 10)` (a picker returns local midnight, which is the previous day in UTC for any zone east of UTC, Cairo included).
- Never `new Date("2026-12-05")` to display a date-only value: it parses as UTC midnight and shows the previous day west of UTC. Parse into local fields (`parse(Value, "yyyy-MM-dd", new Date())`) or format the string directly.
- Date-times are sent as `{ Date: "2026-12-05", Time: "14:30" }` (or the project's local-time field); the server applies the tenant zone, never the browser's zone. A laptop set to UTC in a Cairo branch still books Cairo time.
- "Today", minimum and maximum dates, and disabled days come from the server (tenant zone, server clock); the client copy only greys out choices. The server rejects a past or out-of-window date itself.
- The server validates every date with a date schema (`z.iso.date()` in Zod 4, `z.string().date()` in Zod 3) and every range: `From ≤ To`, at most 366 days inclusive, else `400 VALIDATION_FAILED` (`backend/data/time-zones.md`).
- Every picker has a visible label and a typed alternative; the calendar grid is keyboard navigable (arrows, Page Up/Down for months) and announced.

### Standard — adds

- `react-day-picker` with `dir` from the page, `locale={arEG}` (date-fns) in Arabic, and `weekStartsOn` from tenant settings (Saturday `6` is common in Egypt; Sunday `0` and Monday `1` elsewhere). Arrows follow the visual direction in RTL.
- Display with `Intl.DateTimeFormat` and the tenant zone (`frontend/rtl-i18n.md`); the same numeral choice as the rest of the UI.
- Typed entry: accept `D/M/YYYY` for Arabic and en-GB locales (the placeholder shows the pattern), Arabic-Indic digits and `-` or `.` separators; show the parsed date in words ("5 Dec 2026") under the field so `03/04` cannot be misread silently.
- Range pickers: one control with presets (Today, Yesterday, Last 7 days, This month, Last month) computed from the server's "today" in the tenant zone; the range lives in the URL as two date strings (`frontend/filters-url-state.md`).
- Time input: `<input type="time" step="900">` for 15-minute steps (value is always `HH:mm` whatever the display), or a select of allowed times.
- The server's answer for a date-time returns the resolved instant; the UI shows it back in the tenant zone with the zone name when it differs from the viewer's zone.

### Advanced — adds

- Hijri display beside the Gregorian date with `Intl.DateTimeFormat("ar-EG-u-ca-islamic", …)`; storage stays Gregorian.
- Per-branch working days and holidays from a table feed the disabled days; the server enforces the same table.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User in Dubai or New York picks due date 5 Dec 2026 | Sent and stored as `2026-12-05`; every viewer sees 5 Dec |
| Cairo staff on a laptop set to UTC picks 14:30 on 5 Dec | Sent as local date and time; server converts with `Africa/Cairo`; shown as 14:30 to every Cairo user |
| Local time in the skipped hour of the spring DST change in Cairo | Server resolves by the named rule (gap moves forward) and returns the instant; the UI shows "time adjusted to …" before the user confirms |
| Local time in the repeated hour of the autumn change | Server takes the first occurrence by the same rule; the confirmation shows the zone offset |
| Typed `31/02/2026` or `٣١/٠٢/٢٠٢٦` | Digits normalised, impossible date → field error "not a valid date" |
| Range `From` after `To`, or 2 years long, sent by a script | `400 VALIDATION_FAILED` with `Details` naming `To` (`out_of_range`, `MaxDays: 366`) |
| Attacker posts a booking date the picker disabled (past, holiday, outside the window) | Server checks with its own clock and calendar: `400 VALIDATION_FAILED` for a malformed or out-of-window date, `409` when the slot or day is not available; never trusts the client's disabled list |
| `Date=2026-12-05'--` or a 10 KB string in the URL | Date schema rejects it → filter falls back to the default range on the client, `400` on the server; no query runs |
| Data at 100×: "Last 12 months" report over 5 million orders | Picker sends two strings; server computes UTC bounds with `DayBounds` and queries an index on `(TenantId, CreatedAt)`; the range cap keeps each scan bounded |
| Twice / parallel: user clicks three presets quickly | The range is in the query key; superseded requests abort; only the last range renders |
| Week start changed in tenant settings | Next render of every picker uses the new `weekStartsOn`; stored dates are unchanged |

## Example — Standard, Next.js + react-day-picker + date-fns

```tsx
"use client"

import { DayPicker } from "react-day-picker"
import { arEG, enGB } from "date-fns/locale"
import { format, parse, isValid } from "date-fns"

export const ToDateString = (Day: Date) => format(Day, "yyyy-MM-dd")
export const FromDateString = (Value: string) => {
  const Day = parse(Value, "yyyy-MM-dd", new Date())
  return isValid(Day) ? Day : undefined
}

export function TodayIn(Zone: string) {
  const Parts = new Intl.DateTimeFormat("en-US", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date())
  const Get = (Type: string) => Parts.find((P) => P.type === Type)?.value ?? ""
  return `${Get("year")}-${Get("month")}-${Get("day")}`
}

export function DateField({ Value, OnChange, Locale, WeekStartsOn, MinDate, Label, Id }: DateFieldProps) {
  const Selected = Value ? FromDateString(Value) : undefined
  const Min = FromDateString(MinDate)
  return (
    <div>
      <label htmlFor={Id}>{Label}</label>
      <DateTextInput Id={Id} Value={Value} OnChange={OnChange} Locale={Locale} />
      <DayPicker
        mode="single"
        selected={Selected}
        onSelect={(Day) => OnChange(Day ? ToDateString(Day) : "")}
        locale={Locale === "ar" ? arEG : enGB}
        dir={Locale === "ar" ? "rtl" : "ltr"}
        weekStartsOn={WeekStartsOn}
        disabled={Min ? { before: Min } : undefined}
      />
    </div>
  )
}
```

```ts
export const LocalDateTimeSchema = z.object({
  Date: z.iso.date(),
  Time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
})
```

`MinDate` comes from the server as a date string computed in the tenant zone. `DateTextInput` normalises Arabic digits and parses `D/M/YYYY` with date-fns `parse`, showing the parsed date in words. The server turns `LocalDateTimeSchema` into an instant with the tenant zone and the gap/overlap rule (`backend/data/time-zones.md`). Other stacks: React Aria `DatePicker` uses `CalendarDate` and `ZonedDateTime` from `@internationalized/date`, which keep date-only and zoned values apart by type; Vue uses `v-calendar` or the native inputs.

## Verify

- [ ] `[M]` Set the OS zone to `America/New_York` and to `Asia/Dubai`: pick 5 Dec, reload, still 5 Dec; the request body holds `2026-12-05`.
- [ ] `[M]` `grep -rn "toISOString().slice(0, 10)\|new Date(\"20" src/` finds nothing on date-only paths.
- [ ] `[M]` Post a 2-year range and a malformed date to the API: `400 VALIDATION_FAILED`.
- [ ] `[S]` In Arabic the calendar is mirrored, months are Arabic, the week starts on the tenant's day, arrows move visually.
- [ ] `[S]` Type `٥/١٢/٢٠٢٦`: accepted and shown as 5 Dec 2026.
- [ ] `[A]` A holiday in the branch table is disabled in the picker and rejected by the API.

## Pitfalls

- **`toISOString()` for a date-only field** → local midnight in Cairo is the previous day in UTC, so every picked date saves one day early → local fields.
- **Converting date-times with the browser zone** → staff with a wrong laptop zone book the wrong hour → tenant zone on the server.
- **Client-only disabled dates** → scripts book holidays or the past → server check.
- **Fixed `+02:00` offset** → an hour off half the year since Egypt restored DST → IANA zone.

## Related

`backend/data/time-zones.md` · `frontend/rtl-i18n.md` · `frontend/forms.md` · `frontend/filters-url-state.md` · `frontend/calendar-scheduler-ui.md` · `domains/booking/availability.md`
