# Hijri dates

- **Situation:** showing "١ رمضان ١٤٤٧ هـ" next to the Gregorian date, a Saudi client whose documents (iqama or contract expiry) are written in Hijri, converting a typed Hijri date to Gregorian, Ramadan and Eid dates for schedules, "التاريخ الهجري غلط بيوم", the same code giving different Hijri dates on the server and in the browser.
- **Skip when:** only Gregorian dates are used. Hijri in a date picker UI: `frontend/date-time-pickers.md`; Ramadan opening hours: `domains/egypt/holidays-ramadan-hours.md`; holiday rows: `backend/data/working-days-holidays-calendar.md`.
- **Decision:** dates are stored as Gregorian `date` columns; Hijri is computed for display with `Intl` and the calendar named explicitly as `islamic-umalqura` (checked through `resolvedOptions().calendar` at startup), and a Hijri date typed by a user is converted once at the edge to Gregorian with the original Hijri text and calendar kept beside it. Umm al-Qura is a computed calendar: religious dates announced by sighting (Egypt's Dar al-Ifta, other countries) can differ by a day, so anything religious is a provisional row confirmed by announcement, never a computation. The calendar choice and labels are defaults when the project has none; the owner's rule wins.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Hijri shown next to Gregorian dates on screens or documents |
| Standard | Users type Hijri dates (Gulf documents), Hijri on printed documents, server and client must agree |
| Advanced | Durations or expiries counted in Hijri months or years, several calendars per country |

## Rules

### Minimum — always, never cut

- Store Gregorian `date` (or `timestamptz` for instants). Never store a Hijri date as the only value, and never in a `date` column.
- Name the calendar: `islamic-umalqura` in the locale tag or options (`ar-SA-u-ca-islamic-umalqura`). Never bare `islamic`: under Bun 1.4 it resolves to `islamic-tbla` and under Node 22 to `islamic`, which differ by a day on 18 February 2026. Never `islamic-rgsa`: Bun silently formats it as Gregorian.
- At startup, assert `new Intl.DateTimeFormat("en-u-ca-islamic-umalqura").resolvedOptions().calendar === "islamic-umalqura"`; fail the boot otherwise. An engine that lacks the calendar falls back to Gregorian without an error.
- A Hijri date for a `date` value is formatted with `timeZone: "UTC"` from `YYYY-MM-DDT12:00:00Z`; for an instant, with the tenant zone. Never the server zone.
- Label computed Hijri dates as computed (Umm al-Qura); for Egypt, show "تقريبي" next to religious months unless the date was confirmed.

### Standard — adds

- Hijri input: three numeric parts (year 1357–1500, month 1–12, day 1–30) validated, converted with `FromHijri`; a day that does not exist (30 of a 29-day month) → `400 VALIDATION_FAILED` with `Code: "hijri_day_invalid"`. Keep `HijriText` (`1447-09-01`) and `HijriCalendar` (`islamic-umalqura`) beside the Gregorian column so a later correction can be traced.
- Hijri digits follow the tenant's digit policy (`frontend/arabic-latin-numerals.md`): `ar-SA-u-ca-islamic-umalqura-nu-latn` for Latin digits; the era suffix `هـ` comes from `Intl`, not string concatenation.
- Server-rendered and browser-rendered Hijri must use the same calendar id; a contract test renders a fixed list of dates in both and compares.
- Religious events (Ramadan start, Eid, Arafat) are calendar rows with `IsProvisional` filled from `FromHijri` as the expected date and corrected on announcement; Egypt, Saudi Arabia and others can announce different days.
- Ranges and filters run on the Gregorian column; "Ramadan 1447" as a filter is converted to a Gregorian `[From, To]` once.

### Advanced — adds

- Durations in Hijri ("expires after one Hijri year") are added in Hijri parts (year + 1, same month and day, clamped to the month's last day) and converted back; never 354 days.
- Documents issued by a Gulf authority in Hijri keep the authority's printed Hijri date as the legal value; our conversion is a derived field.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `2026-02-18` with `islamic-umalqura` | `1 رمضان 1447`; `FromHijri(1447, 9, 1)` returns `2026-02-18` |
| Same date with bare `islamic` | Bun shows 2 Ramadan, Node 1 Ramadan: refused in review; explicit calendar only |
| Engine without Umm al-Qura data | Boot assertion fails with a clear message; nothing renders Gregorian labelled as Hijri |
| User types 30 of a 29-day month | `400 VALIDATION_FAILED`, `hijri_day_invalid` |
| Year 1600 or month 13 | `400 VALIDATION_FAILED` before conversion |
| Egypt announces Eid al-Fitr 1447 a day after Umm al-Qura's 2026-03-20 | Holiday row corrected; schedules computed from the provisional row are flagged for recompute |
| `date` value rendered by a server running `TZ=Pacific/Kiritimati` | Same Hijri day: the value is formatted at noon UTC with `timeZone: "UTC"` |
| Order at 23:30 Cairo on 17 February 2026 | Hijri day from the Cairo local date (17 Feb → 29 Shaaban), not the UTC date |
| Data at 100×: a report with 50,000 rows showing Hijri | One cached `Intl.DateTimeFormat`; formatting only the rows of the page shown (at most 100); exports carry Gregorian ISO dates with an optional Hijri column |
| Malicious input `{ Year: 1e9 }` or strings in the parts | Rejected by the schema (integers in range) before any loop runs; the search is bounded to about 17 iterations |
| Twice / parallel: two users confirm the same Eid row | Conditional update on `IsProvisional = true`; the second returns the confirmed row unchanged |

## Example — Standard, Bun

```ts
const Calendar = "islamic-umalqura"
const HijriFormat = new Intl.DateTimeFormat(`en-u-ca-${Calendar}-nu-latn`, { timeZone: "UTC", year: "numeric", month: "numeric", day: "numeric" })
if (HijriFormat.resolvedOptions().calendar !== Calendar) throw new Error("HIJRI_CALENDAR_UNSUPPORTED")

export type THijri = { Year: number; Month: number; Day: number }

export function ToHijri(Day: string): THijri {
  const Parts = HijriFormat.formatToParts(new Date(`${Day}T12:00:00Z`))
  const Get = (T: string) => Number(Parts.find((P) => P.type === T)!.value)
  return { Year: Get("year"), Month: Get("month"), Day: Get("day") }
}

const Compare = (A: THijri, B: THijri) => A.Year - B.Year || A.Month - B.Month || A.Day - B.Day

export function FromHijri(H: THijri) {
  if (!Number.isInteger(H.Year) || H.Year < 1357 || H.Year > 1500 || !Number.isInteger(H.Month) || H.Month < 1 || H.Month > 12 || !Number.isInteger(H.Day) || H.Day < 1 || H.Day > 30)
    throw new AppError("VALIDATION_FAILED", 400, [{ Field: "HijriDate", Code: "out_of_range" }])
  let Low = Date.UTC(1938, 0, 1) / 86_400_000
  let High = Date.UTC(2078, 0, 1) / 86_400_000
  while (Low < High) {
    const Mid = Math.floor((Low + High) / 2)
    if (Compare(ToHijri(new Date(Mid * 86_400_000).toISOString().slice(0, 10)), H) < 0) Low = Mid + 1
    else High = Mid
  }
  const Day = new Date(Low * 86_400_000).toISOString().slice(0, 10)
  if (Compare(ToHijri(Day), H) !== 0) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "HijriDate", Code: "hijri_day_invalid" }])
  return Day
}

export const HijriLabel = (Day: string, LatinDigits: boolean) =>
  new Intl.DateTimeFormat(`ar-SA-u-ca-${Calendar}${LatinDigits ? "-nu-latn" : ""}`, { timeZone: "UTC", dateStyle: "long" }).format(new Date(`${Day}T12:00:00Z`))
```

Checked under Bun 1.4 and Node 22: `FromHijri(ToHijri(d)) === d` for every day from 1940-01-01 to 2075-12-31 (49,674 days, Bun; weekly sample on Node) and with `TZ` set to `Pacific/Kiritimati` and `America/Los_Angeles`; Umm al-Qura gives 1 Ramadan 1447 = 2026-02-18, 1 Shawwal 1447 = 2026-03-20, 10 Dhu al-Hijjah 1447 = 2026-05-27, 1 Muharram 1448 = 2026-06-16, 1 Ramadan 1448 = 2027-02-08 (computed dates, not announcements); 5 months of 1447 have 29 days and reject day 30. Cache `HijriLabel`'s formatter per tag in production.

## Verify

- [ ] `[M]` `grep -rn "u-ca-islamic\b\|calendar: \"islamic\"\|islamic-rgsa" src/` finds nothing; only `islamic-umalqura` (or a named civil calendar the owner chose).
- [ ] `[M]` The boot assertion fails on an engine without the calendar (test with a stub).
- [ ] `[S]` The browser and the server render the same Hijri strings for the fixture list.
- [ ] `[A]` Adding one Hijri year to 30 Ramadan clamps to the month's last day when needed.

## Pitfalls

- **Bare `islamic` tag** → a day's difference between Bun, Node and browsers → `islamic-umalqura` explicitly.
- **Hijri holidays computed in code** → Eid off by a day after the announcement → provisional rows.
- **`354` days for a Hijri year** → expiry dates drift → add in Hijri parts.

## Related

`frontend/date-time-pickers.md` · `frontend/rtl-i18n.md` · `backend/data/time-zones.md` · `backend/data/working-days-holidays-calendar.md` · `domains/egypt/holidays-ramadan-hours.md` · `domains/mena/multi-country-localisation.md`
