# Ramadan and holiday opening hours

- **Situation:** a branch, store, clinic, call centre or delivery service with opening hours; "مواعيد رمضان", closed for iftar, open after tarawih until suhoor at 2 am, short hours on the eve of Eid (وقفة العيد), closed on Eid day one, Sham El-Nessim, "المحل باين مفتوح وهو قافل", orders after midnight that belong to yesterday's shift, Ramadan starting a day later than expected.
- **Skip when:** the question is counting working days for a deadline (`backend/data/working-days-holidays-calendar.md`), legal maximum hours for employees (`domains/hr/working-hours-labour-law-egypt.md`), or slot capacity (`domains/booking/availability.md`, `domains/logistics/delivery-time-slots.md`). This file is when a place is open, per local minute.
- **Decision:** opening hours are data resolved in a fixed order for each local date: a dated override (closed, or special hours) → a dated season (Ramadan, summer) with its own weekly ranges → the normal weekly ranges; a range whose close is not after its open runs past midnight and belongs to the business date it opened on; Ramadan ranges may be set relative to that date's iftar time from an imported table, and Ramadan and Eid dates stay provisional until announced. "Open now" is computed in the branch's IANA zone, never a fixed offset. Hours, offsets and statuses are defaults when the project has none; the owner sets them every year.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch with weekly hours and a few closed days |
| Standard | Ramadan hours, iftar-relative closing, overnight ranges, holiday overrides, an "open now" badge or order cut-off |
| Advanced | Many branches, a platform template per season, iftar times per city, hours pushed to maps and aggregators |

## Rules

### Minimum — always, never cut

- Tables: `BranchHours (BranchId, Weekday, Open time, Close time)` (several rows per weekday allowed, none = closed), `HourOverrides (BranchId, Day date, Open, Close, IsClosed, Name)` unique `("TenantId", "BranchId", "Day")`; each table carries `TenantId`, and every read and write filters by it.
- Evaluate in the branch zone (default `Africa/Cairo`): local date and minute from `Intl.DateTimeFormat` with `timeZone`, never `getHours()` on the server and never `+02:00` (Egypt has DST again since 2023, `backend/data/time-zones.md`).
- `Close <= Open` means the range ends after midnight; minutes after midnight belong to the previous business date for reports, shifts and order numbering.
- Holiday dates are rows, never constants: the official list and the moved-by-decree days come from the calendar of `backend/data/working-days-holidays-calendar.md`; a holiday there does not close a branch by itself, an `HourOverrides` row does (restaurants open on Eid, offices close).
- Times are validated at the edge (`HH:MM`, 00:00–23:59, at most 4 ranges per day, overlapping ranges in one day refused) → `400 VALIDATION_FAILED`.

### Standard — adds

- `HourSeasons (Id, BranchId, Name, From date, To date, IsProvisional)` with `SeasonHours (SeasonId, Weekday, Open, Close)`; seasons of one branch must not overlap (`EXCLUDE USING gist ("TenantId" WITH =, "BranchId" WITH =, daterange("From", "To", '[]') WITH &&)` with `btree_gist`, or a check in the same transaction under a lock on the branch).
- Ramadan is a season entered from the expected dates with `IsProvisional = true` and corrected when the start is announced (Egypt follows Dar al-Ifta's announcement, which can differ by a day from Umm al-Qura and from Gulf countries: `domains/egypt/hijri-dates.md`). Customers see "provisional" next to Ramadan and Eid hours until confirmed.
- A time may be iftar-relative (`{ IftarOffset: -30 }` = 30 minutes before iftar). Iftar (Maghrib) times come from a yearly imported table `IftarTimes (CityId, Day, Iftar)` from a source the owner trusts; never compute astronomy in the app. A missing row for a day that needs it fails loudly (`IFTAR_TIME_MISSING`) and alerts, never guesses 18:00.
- Eve of Eid and similar days are `HourOverrides` with short hours; an override wins over the season and the weekly rule, and stops yesterday's overnight range only if that range is itself overridden.
- Order acceptance and slot generation read the same resolver; an order placed in a closed minute → `409 BRANCH_CLOSED` with the next opening instant.
- Hours are cached per branch in memory with invalidation on edit; resolving "open now" is pure computation.

### Advanced — adds

- A platform template per season and city ("Ramadan 2027 Cairo") copied into tenants' branches; template changes are offered, not pushed.
- Hours exported to Google Business Profile or delivery aggregators by a job after every edit, with the "special hours" fields for overrides (`integrations/delivery-aggregators-talabat.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ramadan season 11:00 → iftar −30 and iftar +60 → 02:00, iftar 17:52 Cairo | Open 11:00–17:22 and 18:52–02:00; closed 17:22–18:52 |
| Order at 01:30 on 25 February 2026, Ramadan season with a range open until 02:00 | Accepted; business date 24 February (the range opened then) |
| Eve of Eid override 10:00–16:00, Eid day override closed | 16:00 onward closed; no overnight spill from the eve; Eid closed all day |
| Ramadan announced to start a day later than entered | Admin moves `From`; provisional flag cleared; orders already accepted are not touched |
| Iftar row missing for a Ramadan day | `IFTAR_TIME_MISSING` raised at resolve and an alert; the branch shows "hours unavailable", never a guessed time |
| 19:30 UTC in July (22:30 Cairo, summer offset +03:00) with close 22:00 | Closed; a fixed `+02:00` reads 21:30 and wrongly answers open |
| A day with ranges 10:00–15:00 and 14:00–20:00 | `400 VALIDATION_FAILED` (overlap) at save |
| Two Ramadan seasons overlapping for one branch | Second save refused `409 SEASON_OVERLAP` |
| Another tenant's `BranchId` in an hours update | `404`; the update's `WHERE` has `TenantId` |
| Data at 100×: 2,000 branches, 500 "open now" reads/s at iftar | Hours, seasons, overrides and iftar times for the week cached per branch; the check is in-memory, no query per read |
| Twice / parallel: two admins add the same Eid override | Unique `("TenantId", "BranchId", "Day")` on `HourOverrides`; the second insert hits `23505` (read from `err.cause.code` in drizzle 0.44+) → `409 OVERRIDE_EXISTS` |

## Example — Standard, Bun

```ts
export type TTime = string | { IftarOffset: number }
export type TRange = { Open: TTime; Close: TTime }
export type TSchedule = { Zone: string; Weekly: Record<number, TRange[]>; Seasons: { From: string; To: string; Weekly: Record<number, TRange[]> }[]; Overrides: Record<string, TRange[]>; Iftar: Record<string, string> }

const LocalParts = (Instant: Date, Zone: string) => {
  const P = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(Instant).map((X) => [X.type, X.value]))
  return { Day: `${P.year}-${P.month}-${P.day}`, Minutes: Number(P.hour) * 60 + Number(P.minute) }
}
const PrevDay = (Day: string) => new Date(Date.parse(`${Day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
const ToMinutes = (T: string) => Number(T.slice(0, 2)) * 60 + Number(T.slice(3, 5))

function Resolve(S: TSchedule, Day: string, T: TTime) {
  if (typeof T === "string") return ToMinutes(T)
  if (!S.Iftar[Day]) throw new AppError("IFTAR_TIME_MISSING", 500)
  return ToMinutes(S.Iftar[Day]) + T.IftarOffset
}

export function RangesFor(S: TSchedule, Day: string) {
  const Weekday = new Date(`${Day}T00:00:00Z`).getUTCDay()
  const Season = S.Seasons.find((X) => X.From <= Day && Day <= X.To)
  return (S.Overrides[Day] ?? (Season ? Season.Weekly[Weekday] : S.Weekly[Weekday]) ?? []).map((R) => {
    const Open = Resolve(S, Day, R.Open)
    const Close = Resolve(S, Day, R.Close)
    return { Open, Close: Close <= Open ? Close + 1440 : Close }
  })
}

export function OpenBusinessDay(S: TSchedule, Instant: Date) {
  const { Day, Minutes } = LocalParts(Instant, S.Zone)
  if (RangesFor(S, Day).some((R) => Minutes >= R.Open && Minutes < R.Close)) return Day
  const Yesterday = PrevDay(Day)
  return RangesFor(S, Yesterday).some((R) => Minutes + 1440 >= R.Open && Minutes + 1440 < R.Close) ? Yesterday : null
}
```

`OpenBusinessDay` returns the business date the instant belongs to, or `null` when closed. Checked under Bun 1.4 with `TZ=Asia/Tokyo` and the default zone (11 cases): Ramadan 2026 split around a 17:52 iftar, a 01:30 order counted on the previous date, the eve-of-Eid override ending the day at 16:00 with no spill into Eid, a missing iftar row throwing, and 22:30 Cairo in July (DST, `19:30Z`) open while 23:00 is closed. In production cache one `Intl.DateTimeFormat` per zone.

## Verify

- [ ] `[M]` `grep -rn "getHours()\|+02:00" src/` finds no opening-hours code.
- [ ] `[M]` A test with `TZ` set to a non-Cairo zone gives the same answers.
- [ ] `[S]` A missing iftar row alerts instead of opening or closing silently.
- [ ] `[S]` Orders between midnight and the overnight close carry the previous business date.
- [ ] `[A]` Editing a season pushes special hours to the connected channels once.

## Pitfalls

- **Ramadan hours as edits to the normal week** → normal hours lost and re-typed after Eid → dated season rows.
- **Iftar hard-coded at 18:00** → shop closed while customers wait, or open with no staff → imported daily times.
- **Overnight close stored as 23:59** → suhoor orders rejected → `Close <= Open` means after midnight.

## Related

`backend/data/working-days-holidays-calendar.md` · `backend/data/time-zones.md` · `domains/egypt/hijri-dates.md` · `domains/restaurants/table-reservations.md` · `domains/logistics/delivery-time-slots.md` · `domains/hr/working-hours-labour-law-egypt.md`
