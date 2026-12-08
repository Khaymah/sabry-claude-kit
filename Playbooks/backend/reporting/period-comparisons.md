# Period comparisons

- **Situation:** "vs last month", "vs same month last year", month-to-date against last month, week over week, growth %, "the comparison says −70% every morning", Ramadan this year against Ramadan last year, branches that opened mid-period, a loss turning into a profit.
- **Skip when:** a single period's figure with no comparison (`backend/reporting/report-definitions.md`); dashboard tile mechanics (`backend/reporting/dashboards-kpis.md`).
- **Decision:** the server builds both ranges from one function (in local days of the tenant zone, with the same elapsed wall-clock time when the current period is not over, aligned by a named rule: previous period, previous month clamped, same date last year, or same weekday last year), computes both with the same metric, filters and scope in one statement, and returns the absolute change and the percent change in basis points, which is `null` when the base is zero or the two values have different signs; the response names both ranges. Codes and labels are defaults when the project has none; same metric, same scope and the zero-base rule are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One comparison mode on a few figures |
| Standard | Several modes, partial periods, like-for-like branches, holiday-aware labels |
| Advanced | Fiscal-period comparisons, comparisons against published snapshots |

## Rules

### Minimum — always, never cut

- The client sends `Compare=PreviousPeriod|PreviousMonth|LastYearSameDate|LastYearSameWeekday`; the server computes the comparison range. The client never sends the comparison dates.
- `Now` is read once per request and used for both ranges, so the two sides cover the same elapsed time.
- A partial current period is compared with the same elapsed local wall-clock time: 1–10 December up to 10:00 against 1–10 November up to 10:00, never the whole of November.
- `PreviousMonth` and `LastYearSameDate` clamp to the month's last day (31 March → 28 or 29 February; 29 February → 28 February).
- `LastYearSameWeekday` shifts by 364 days, keeping the weekday mix (Friday and Saturday weigh differently in Egypt).
- Change % = (Current − Base) ÷ |Base| in basis points, rounded half away from zero, from `bigint` minor units; `Base = 0` → `null` ("new"); different signs (loss to profit) → `null` with the absolute change shown.
- Both sides use the same metric, statuses, scope and currency (`backend/reporting/report-definitions.md`); distinct counts are computed per range, never derived.
- Each range is at most 366 days and both are validated at the edge → `400 VALIDATION_FAILED`.

### Standard — adds

- Like-for-like (optional flag): only branches open for the whole of both ranges; the response lists excluded branches.
- Holidays that move in the Gregorian calendar (Ramadan, Eid al-Fitr, Eid al-Adha move about 11 days earlier each year) come from a dated `HolidayPeriods` table the owner maintains; a comparison whose ranges overlap such a period differently carries a `CalendarShift` flag, and an optional `AlignedTo=Ramadan` mode compares day N of Ramadan with day N of last year's Ramadan.
- Small bases (default under 20 orders) carry a `LowBase` flag so +300% on 3 orders is not headlined.
- High inflation: money comparisons are nominal; when the owner wants volume, quantities and order counts are shown next to amounts. Amounts are never adjusted by an index silently.
- Fiscal comparisons map periods through the fiscal calendar (`backend/reporting/fiscal-calendars.md`).

### Advanced — adds

- Comparing with a published snapshot shows "published" and "now" side by side (`backend/reporting/report-snapshots.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10 December 10:00 Cairo, month-to-date vs previous month | 1 Nov 00:00 – 10 Nov 10:00 local against 1 Dec 00:00 – 10 Dec 10:00 local |
| 31 March 10:00, month-to-date vs previous month | Base end clamps to the last day: 1 February 00:00 – 28 February (or 29) 10:00 local; the response names both ranges |
| Base 0 EGP, current 5,000 EGP | Absolute +5,000 EGP; percent `null`, label "new" |
| Base −2,000 EGP loss, current +1,000 EGP profit | Absolute +3,000 EGP; percent `null` |
| Base −2,000, current −1,000 | +50% (the loss halved), by dividing by \|Base\| |
| Week containing the last Friday of April (Cairo DST starts) | Day bounds from `DayBounds`; the 23-hour day is a whole local day on both sides |
| Branch opened 15 November, like-for-like December vs November | Excluded from both sides and listed |
| First Ramadan week this year vs the same dates last year | `CalendarShift` flag; `AlignedTo=Ramadan` offered |
| `BranchId` of another tenant or outside the caller's scope | `404 BRANCH_NOT_FOUND` |
| `From=2001-01-01` with a 25-year range | `400 VALIDATION_FAILED` |
| Data at 100×: 10M orders, year vs year | One statement with two `FILTER` aggregates over `(TenantId, PaidAt)` ranges, or daily summaries for full days plus live today |
| Twice / parallel: the screen refreshes at 10:00:00 and 10:00:59 | Each request pins its own `Now` for both sides; the two responses are each internally consistent |

## Example — Standard, Bun + Hono + Drizzle

```ts
const AddDays = (Day: string, N: number) => new Date(Date.parse(`${Day}T00:00:00Z`) + N * 86_400_000).toISOString().slice(0, 10)

function AddMonthsClamped(Day: string, N: number) {
  const [Y, M, D] = Day.split("-").map(Number)
  const Last = new Date(Date.UTC(Y, M - 1 + N + 1, 0)).getUTCDate()
  return new Date(Date.UTC(Y, M - 1 + N, Math.min(D, Last))).toISOString().slice(0, 10)
}

export function BaseRange(Mode: TCompareMode, From: string, To: string) {
  const Days = (Date.parse(To) - Date.parse(From)) / 86_400_000 + 1
  if (Mode === "PreviousPeriod") return { From: AddDays(From, -Days), To: AddDays(From, -1) }
  if (Mode === "PreviousMonth") return { From: AddMonthsClamped(From, -1), To: AddMonthsClamped(To, -1) }
  if (Mode === "LastYearSameDate") return { From: AddMonthsClamped(From, -12), To: AddMonthsClamped(To, -12) }
  return { From: AddDays(From, -364), To: AddDays(To, -364) }
}

export function ChangeBps(Current: bigint, Base: bigint): bigint | null {
  if (Base === 0n || (Current < 0n) !== (Base < 0n)) return null
  const Abs = Base < 0n ? -Base : Base
  const Diff = (Current - Base) * 10_000n
  return Diff >= 0n ? (Diff + Abs / 2n) / Abs : -((-Diff + Abs / 2n) / Abs)
}

export async function CompareSales(F: TReportFilter, Mode: TCompareMode, From: string, To: string, Today: string, Zone: string, Now: Date) {
  const B = BaseRange(Mode, From, To)
  const NowIso = Now.toISOString()
  const CurEnd = To === Today ? sql`${NowIso}::timestamptz` : DayBounds(To, Zone).End
  const BaseEnd = To === Today ? sql`((${B.To}::date)::timestamp + ((${NowIso}::timestamptz AT TIME ZONE ${Zone}) - (${Today}::date)::timestamp)) AT TIME ZONE ${Zone}` : DayBounds(B.To, Zone).End
  const InCur = and(gte(Orders.PaidAt, DayBounds(From, Zone).Start), lt(Orders.PaidAt, CurEnd))
  const InBase = and(gte(Orders.PaidAt, DayBounds(B.From, Zone).Start), lt(Orders.PaidAt, BaseEnd))
  const [Row] = await ReportDb.select({
    CurrentMinor: sql<string>`coalesce(sum(${Orders.TotalMinor} - ${Orders.TaxMinor}) FILTER (WHERE ${InCur}), 0)::text`,
    BaseMinor: sql<string>`coalesce(sum(${Orders.TotalMinor} - ${Orders.TaxMinor}) FILTER (WHERE ${InBase}), 0)::text`,
  }).from(Orders).where(and(PaidSalesWhereWithoutDates(F), or(InCur, InBase)))
  const Current = BigInt(Row.CurrentMinor), Base = BigInt(Row.BaseMinor)
  return { Current: { From, To }, Base: B, CurrentMinor: Row.CurrentMinor, BaseMinor: Row.BaseMinor, ChangeMinor: (Current - Base).toString(), ChangeBps: ChangeBps(Current, Base)?.toString() ?? null, AsOf: Now }
}
```

The base range's end for a partial day is last period's same local wall-clock time (`To` day + the elapsed local time of today), so a DST change between the two dates does not shift it by an hour (checked on PG16 for 24 April 2026, the Cairo DST start). `Now` travels as `toISOString()` with `::timestamptz`: a JS `Date` inside a raw `sql` template makes the postgres driver throw. `PaidSalesWhereWithoutDates` is the metric's `Where` with tenant, scope and statuses but no range; `F` holds one currency (the caller groups by currency for several). `From` and `To` are validated dates, `From <= To`, at most 366 days apart, and `To` not after `Today`.

Other stacks: the same two-`FILTER` statement in any SQL; BI tools' "previous period" functions must be checked for the partial-period and clamping rules before use.

## Verify

- [ ] `[M]` At 10:00 on the 10th, the base covers the 1st to the 10th at 10:00 of the previous month.
- [ ] `[M]` `ChangeBps(5000n, 0n)` is `null`; `ChangeBps(-1000n, -2000n)` is `5000n`; `ChangeBps(1000n, -2000n)` is `null`.
- [ ] `[M]` 31 March vs previous month gives 1–28 February in 2027.
- [ ] `[S]` Like-for-like excludes a branch opened mid-period on both sides.
- [ ] `[S]` A Ramadan week comparison carries `CalendarShift`.
- [ ] `[A]` A comparison against a snapshot shows both values with their `AsOf`.

## Pitfalls

- **Partial today vs a full yesterday** → every morning looks like a crash → same elapsed time.
- **`(Current − Base) / Base` with a negative base** → a shrinking loss shows as a decline → divide by \|Base\|, `null` across signs.
- **Comparison dates computed in the browser** → UTC vs Cairo off by a day → server-built ranges.
- **Same dates last year** for weekday-driven sales → an extra Friday distorts the week → 364-day shift.

## Related

`backend/reporting/report-definitions.md` · `backend/reporting/dashboards-kpis.md` · `backend/reporting/fiscal-calendars.md` · `backend/reporting/kpi-catalog.md` · `backend/data/time-zones.md` · `backend/data/money.md`
