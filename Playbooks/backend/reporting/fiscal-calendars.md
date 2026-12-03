# Fiscal calendars in reports

- **Situation:** "our year starts in July", reports by fiscal year, quarter or period instead of calendar months, FY labels ("FY2027"), 4-4-5 or 52/53-week retail calendars, the company changed its fiscal year start, week numbers and week start, "Q1 shows the wrong months".
- **Skip when:** the tenant uses the calendar year and calendar months only; posting and closing accounting periods (`domains/accounting/period-close.md` owns `FiscalPeriods` status and posting rules).
- **Decision:** fiscal periods are rows per tenant (fiscal year, quarter, period number, start and end local dates) generated ahead from the tenant's fiscal settings, and every report maps local dates to fiscal periods by joining those rows, never by month arithmetic in code; when the project already has `FiscalPeriods` from accounting, reports read that table instead of a second one. The fiscal year is labelled by the year it ends in unless the owner says otherwise, and changing the fiscal-year start adds a transition period instead of relabelling history. Labels and the default start month are defaults when the project has none; the tenant filter and non-overlapping periods are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A fiscal year starting in a month other than January, with monthly periods |
| Standard | Quarters, week numbering, comparisons by fiscal period, a change of fiscal year start |
| Advanced | 4-4-5 or 52/53-week calendars, several calendars per tenant (management and tax) |

## Rules

### Minimum — always, never cut

- Tenant settings hold `FiscalYearStartMonth` (default 1) and the label rule (default: labelled by the end year, so July 2026 – June 2027 is FY2027); show both start and end dates wherever only the label would be ambiguous.
- `FiscalCalendar (TenantId, CalendarKey, FiscalYear, PeriodNumber, Quarter, StartDate date, EndDate date)` with unique `(TenantId, CalendarKey, FiscalYear, PeriodNumber)` and no overlaps per calendar (`EXCLUDE USING gist ("TenantId" WITH =, "CalendarKey" WITH =, daterange("StartDate", "EndDate", '[]') WITH &&)`, which needs `CREATE EXTENSION btree_gist`).
- A date belongs to a period by its local date in the tenant zone (`backend/data/time-zones.md`): an order at 22:30 UTC on 30 June is 1 July in Cairo summer time.
- A yearly job generates periods at least two years ahead; a report range that reaches dates with no period → `409 FISCAL_CALENDAR_MISSING`, never a guessed period.
- Reports aggregate by local day first (daily summaries, `backend/reporting/dashboards-kpis.md`) and then map days to periods, so the join is a few hundred rows, not millions.
- `FiscalYear` and `Quarter` in requests are validated integers in a sane range (2000–2100, 1–4) → else `400 VALIDATION_FAILED`.

### Standard — adds

- Changing the fiscal year start never rewrites past rows: the accountant chooses a short or long transition year, generated as its own rows with an explicit label (for example "FY2027 (6 months)"); comparisons across it are flagged.
- Week numbering uses the tenant's week start (default Saturday for Egypt, confirmed with the owner because many businesses count from Sunday); fiscal weeks are numbered from the fiscal year start and a partial first week is labelled.
- Fiscal-period comparisons align by period number, not by calendar month (`backend/reporting/period-comparisons.md`).
- When accounting exists, period status (`Open`, `Closed`) comes from `FiscalPeriods`; a report on a closed period can be read from its snapshot (`backend/reporting/report-snapshots.md`).

### Advanced — adds

- 4-4-5 (or 4-5-4, 5-4-4) calendars: periods are whole weeks; the year ends on the configured weekday nearest (or last before) the end of the anchor month, which gives a 53-week year every 5 or 6 years; the extra week goes to the last period and year-over-year comparisons of that period carry a `Week53` flag.
- Several calendars per tenant (`CalendarKey`: `Management`, `Tax`) with the report naming which one it uses.

## Fiscal facts to confirm (dated)

| As of | Fact | Status |
|---|---|---|
| 2026-12 | Egypt's state budget year runs 1 July – 30 June; many Egyptian companies use the calendar year, others choose a different year end in their statutes | Confirm each tenant's year end with the owner's accountant; never assume July |

## Edge cases

| Case | Expected behaviour |
|---|---|
| FY starts July; order paid 30 June 2027 23:30 Cairo | FY2027, period 12 |
| Order paid 30 June 2027 22:30 UTC (1 July 01:30 Cairo, UTC+3) | FY2028, period 1 |
| Tenant moves the fiscal start from January to July in 2027 | A transition period January–June 2027 labelled by the accountant's choice; FY2026 and earlier unchanged |
| 4-4-5 year with 53 weeks | Week 53 in the last period; its comparison with last year's period carries `Week53` |
| Report range ends in 2030, calendar generated until 2028 | `409 FISCAL_CALENDAR_MISSING`; the generator job alerts that it is behind |
| Admin inserts an overlapping period by hand | The exclusion constraint rejects it |
| `FiscalYear=99999` or `Quarter=5` | `400 VALIDATION_FAILED` |
| Report for another tenant's calendar key | Rows are always joined on the caller's `TenantId`; an unknown or foreign key → `404 CALENDAR_NOT_FOUND` |
| Old rows: years of orders before the fiscal calendar existed | The generator builds past years too (from the earliest order), with the start month the accountant confirms |
| Data at 100×: 10M orders grouped by fiscal quarter for 5 years | Daily summary rows (about 1,830 per branch and currency) joined to about 60 period rows |
| Twice / parallel: the yearly generator runs twice | Unique key plus `ON CONFLICT DO NOTHING`; the second run adds nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function MonthlyFiscalYear(FiscalYear: number, StartMonth: number) {
  const FirstYear = StartMonth === 1 ? FiscalYear : FiscalYear - 1
  return Array.from({ length: 12 }, (_, I) => {
    const Start = new Date(Date.UTC(FirstYear, StartMonth - 1 + I, 1))
    const End = new Date(Date.UTC(FirstYear, StartMonth + I, 0))
    return { FiscalYear, PeriodNumber: I + 1, Quarter: Math.floor(I / 3) + 1, StartDate: Start.toISOString().slice(0, 10), EndDate: End.toISOString().slice(0, 10) }
  })
}

export async function EnsureFiscalYears(TenantId: string, StartMonth: number, Years: number[]) {
  const Rows = Years.flatMap((Y) => MonthlyFiscalYear(Y, StartMonth)).map((P) => ({ TenantId, CalendarKey: "Management", ...P }))
  await db.insert(FiscalCalendar).values(Rows).onConflictDoNothing({ target: [FiscalCalendar.TenantId, FiscalCalendar.CalendarKey, FiscalCalendar.FiscalYear, FiscalCalendar.PeriodNumber] })
}

export async function SalesByFiscalQuarter(F: TReportFilter, FromYear: number, ToYear: number) {
  return ReportDb.select({
    FiscalYear: FiscalCalendar.FiscalYear,
    Quarter: FiscalCalendar.Quarter,
    Currency: DailySales.Currency,
    SalesMinor: sql<string>`sum(${DailySales.SalesMinor} - ${DailySales.RefundsMinor})::text`,
  })
    .from(FiscalCalendar)
    .innerJoin(DailySales, and(eq(DailySales.TenantId, FiscalCalendar.TenantId), between(DailySales.Day, FiscalCalendar.StartDate, FiscalCalendar.EndDate)))
    .where(and(eq(FiscalCalendar.TenantId, F.TenantId), eq(FiscalCalendar.CalendarKey, "Management"), between(FiscalCalendar.FiscalYear, FromYear, ToYear), InScope(DailySales, F.Scope, F.BranchIds)))
    .groupBy(FiscalCalendar.FiscalYear, FiscalCalendar.Quarter, DailySales.Currency)
    .orderBy(FiscalCalendar.FiscalYear, FiscalCalendar.Quarter)
}
```

`MonthlyFiscalYear(2027, 7)` yields July 2026 – June 2027 as FY2027 (label by end year); with `StartMonth = 1`, FY2027 is the calendar year 2027. The caller checks that every year in `FromYear..ToYear` has 12 periods (else `409 FISCAL_CALENDAR_MISSING`) and that the range is at most 10 years. `DailySales.Day` is already the tenant's local date, so no time zone math happens in the join. A 4-4-5 generator replaces `MonthlyFiscalYear` and writes the same table.

Other stacks: a date dimension table (`DimDate` with fiscal columns per tenant) in a warehouse serves the same role; Power BI and Metabase join to it rather than computing fiscal periods in formulas.

## Verify

- [ ] `[M]` With a July start, an order at 1 July 01:30 Cairo lands in period 1 of the next fiscal year.
- [ ] `[M]` Inserting an overlapping period fails.
- [ ] `[M]` A range beyond the generated calendar returns `409`.
- [ ] `[S]` Changing the fiscal start leaves earlier years' labels and totals unchanged.
- [ ] `[A]` A 53-week year puts week 53 in the last period and flags its comparison.

## Pitfalls

- **Fiscal quarter as `floor((month − start) / 3)` in code** → wrong for transition years and 4-4-5 calendars → period rows.
- **Labelling by start year in one screen and end year in another** → "FY2026" means two different years → one label rule.
- **Mapping UTC timestamps to periods** → orders after 21:00 or 22:00 UTC land in the wrong month → local dates.
- **Recomputing history after a fiscal-start change** → published figures move → transition period.

## Related

`domains/accounting/period-close.md` · `backend/reporting/period-comparisons.md` · `backend/reporting/dashboards-kpis.md` · `backend/reporting/report-snapshots.md` · `backend/data/time-zones.md` · `backend/workflows/scheduled-jobs.md`
