# Deal forecasting

- **Situation:** "هنقفل كام الشهر ده", the sales forecast for this month or quarter, weighted pipeline by stage, commit versus best case, a manager's call on top of the reps' numbers, "last week the forecast said 2M and now it says 1.2M, which deals slipped?", forecast accuracy, deals whose close date already passed.
- **Skip when:** the only need is a count or sum of open deals per stage (a board query, `domains/crm/leads-pipeline.md`), or forecasting lives in a BI tool fed from the warehouse.
- **Decision:** the forecast is computed from stored deal fields only (`AmountMinor`, `Currency`, `ExpectedCloseDate`, the rep's `ForecastCategory` and the stage's `ProbabilityBps`), per currency, in integers, with closed-won read from `WonAt` in the tenant zone; reps own their deals' categories, managers add their own call as `ForecastSubmissions` rows and never edit reps' deals; a weekly job freezes `ForecastSnapshots` so slippage and accuracy are compared against what was said, not recomputed from today's data. Names and defaults apply when the project has none; the owner's categories and periods win. Integer money, tenant and scope filters and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Sum of open deals by expected close month, per rep |
| Standard | Forecast categories, weighted pipeline, manager submissions, weekly snapshots, slippage report |
| Advanced | Fiscal quarters, multi-currency roll-ups with dated rates, accuracy scoring per rep, AI hints flagged as hints |

## Rules

### Minimum — always, never cut

- Deals (the `Leads` rows of `leads-pipeline.md`, or a `Deals` table where the project separates them) carry `AmountMinor bigint`, `Currency`, `ExpectedCloseDate date`, `ForecastCategory`, `WonAt`; amounts per `backend/data/money.md`.
- `ExpectedCloseDate` is a calendar date in the tenant's terms (no time, no zone shift), validated at the edge within one year back and three years ahead → else `400 VALIDATION_FAILED`.
- Totals are per currency; EGP and USD deals are never added unless a dated rate is applied and stored (Advanced).
- Every forecast query runs through `InCrmScope` (`domains/crm/territories-teams.md`): a rep sees their deals, a leader their team's subtree.
- Period ranges are at most 366 days; closed-won uses `WonAt` within `DayBounds` of the period's first and last day in the tenant zone (`backend/data/time-zones.md`).

### Standard — adds

- `ForecastCategory` is one of `Pipeline`, `BestCase`, `Commit`, `Omitted`, defaulting from the stage (`PipelineStages.DefaultCategory`) and changed only by the deal owner; every change of category, amount or close date writes a `DealChanges` row (old, new, who, when).
- `PipelineStages.ProbabilityBps` is an integer 0–10,000; weighted value = `SUM("AmountMinor"::numeric * "ProbabilityBps")` then one half-up division by 10,000 per group, so per-row rounding and `bigint` overflow never happen.
- Forecast view per period: closed-won, `Commit`, `BestCase`, `Pipeline` and weighted, each per currency, with deal counts; `Omitted` deals are listed but never summed.
- Overdue close dates (open deals with `ExpectedCloseDate` before today in the tenant zone) belong to no period: they are shown in their own list, and a weekly reminder asks the owner to update or close them.
- `ForecastSubmissions(TenantId, PeriodStart, UserId, Currency, CommitMinor, BestCaseMinor, Note, SubmittedAt)` are append-only; the latest row per `(PeriodStart, UserId, Currency)` is the current call. A manager's submission covers their subtree and sits beside the sum of the reps' calls, never overwrites them.
- Snapshot job (default Sunday 08:00 Cairo) inserts `ForecastSnapshots(TenantId, SnapshotDate, PeriodStart, OwnerId, TeamId, Category, Currency, AmountMinor, WeightedMinor, DealCount)` with a unique index on `(TenantId, SnapshotDate, PeriodStart, OwnerId, TeamId, Category, Currency) NULLS NOT DISTINCT` (a deal may have no team); snapshots are never updated.
- Slippage report: deals in last week's snapshot period whose `DealChanges` moved the close date out, lowered the amount, or were lost, with the deltas.
- Accuracy per rep = closed-won at period end versus their first submission of the period, in basis points, from stored rows only.

### Advanced — adds

- Fiscal periods from `backend/reporting/fiscal-calendars.md` instead of calendar months.
- Roll-up to one reporting currency with `ExchangeRates(Currency, Day, RateMicros)`; both the original and converted amounts are shown.
- Model-based hints ("this deal usually slips") shown as hints next to the rep's category, never replacing it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Deal of 1,000,000.00 EGP at a stage with 3,333 bps, and two more of 0.01 EGP at the same stage | Weighted = `ROUND((100,000,000 + 1 + 1) × 3,333 / 10,000)` = 33,330,001 minor (333,330.01 EGP); rounding each deal would give 33,330,000 |
| `AmountMinor` near the 15-digit limit times 10,000 bps | Multiplied as `numeric`, so no `bigint` overflow and no `500` |
| Deal won at 23:30 Cairo on 31 March | Counted as closed-won in March, because `WonAt` is compared to `DayBounds` in the tenant zone |
| Open deal with close date last week | Not in any period's forecast; listed under overdue close dates and its owner reminded |
| Rep moves a `Commit` deal from June to July on 28 June | Current June forecast drops it; the Sunday snapshot still shows it in June; the slippage report lists it with the new date |
| Manager tries to set a rep's deal to `Commit` | `403`; the manager records their own call in a submission instead |
| Request for a 2-year range, or `ExpectedCloseDate` of year 2099 | `400 VALIDATION_FAILED` with `Details` naming the field |
| Rep asks for the forecast of another team, or a deal id of another tenant | Rows filtered out by `InCrmScope`; a deal id outside the scope → `404` |
| Deals in EGP and USD in one team | Two currency rows; no total across currencies until rates are configured |
| Old deals with no close date | Shown in a "no close date" bucket, excluded from forecasts and counted, so the gap is visible |
| Data at 100×: 2M open deals, 3,000 reps, forecast screen 50 times a minute | One `GROUP BY` over partial index `("TenantId", "ExpectedCloseDate", "OwnerId") WHERE "Status" = 'open'`, cached 60 s per scope; trend charts read snapshots, never replay history |
| Twice / parallel: the snapshot job runs twice on Sunday | The unique key makes the second insert a no-op; the week has one snapshot |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ForecastForPeriod(Ctx: TCrmCtx, From: string, To: string, Zone: string, Now: Date) {
  const Days = (Date.parse(To) - Date.parse(From)) / 86_400_000
  if (!(Days >= 0 && Days < 366)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "To", Code: "out_of_range", Params: { MaxDays: 366 } }])
  const Today = new Intl.DateTimeFormat("en-CA", { timeZone: Zone }).format(Now)
  const OpenFrom = From > Today ? From : Today
  const Open = await db.select({
    Category: Leads.ForecastCategory, Currency: Leads.Currency,
    AmountMinor: sql<string>`SUM(${Leads.AmountMinor})`,
    WeightedMinor: sql<string>`ROUND(SUM(${Leads.AmountMinor}::numeric * ${PipelineStages.ProbabilityBps}) / 10000)`,
    Deals: sql<number>`COUNT(*)::int`,
  }).from(Leads)
    .innerJoin(PipelineStages, and(eq(PipelineStages.Id, Leads.StageId), eq(PipelineStages.TenantId, Leads.TenantId)))
    .where(and(InCrmScope(Leads, Ctx.Scope), eq(Leads.Status, "open"), ne(Leads.ForecastCategory, "Omitted"), gte(Leads.ExpectedCloseDate, OpenFrom), lte(Leads.ExpectedCloseDate, To)))
    .groupBy(Leads.ForecastCategory, Leads.Currency)
  const { Start } = DayBounds(From, Zone)
  const { End } = DayBounds(To, Zone)
  const Won = await db.select({ Currency: Leads.Currency, AmountMinor: sql<string>`SUM(${Leads.AmountMinor})`, Deals: sql<number>`COUNT(*)::int` })
    .from(Leads)
    .where(and(InCrmScope(Leads, Ctx.Scope), eq(Leads.Status, "won"), gte(Leads.WonAt, Start), lt(Leads.WonAt, End)))
    .groupBy(Leads.Currency)
  return { Open, Won }
}

export async function SnapshotForecast(TenantId: string, SnapshotDate: string, PeriodStart: string, PeriodEnd: string) {
  await db.execute(sql`
    INSERT INTO "ForecastSnapshots" ("TenantId", "SnapshotDate", "PeriodStart", "OwnerId", "TeamId", "Category", "Currency", "AmountMinor", "WeightedMinor", "DealCount")
    SELECT L."TenantId", ${SnapshotDate}::date, ${PeriodStart}::date, L."OwnerId", L."TeamId", L."ForecastCategory", L."Currency",
      SUM(L."AmountMinor"), ROUND(SUM(L."AmountMinor"::numeric * S."ProbabilityBps") / 10000), COUNT(*)
    FROM "Leads" L JOIN "PipelineStages" S ON S."Id" = L."StageId" AND S."TenantId" = L."TenantId"
    WHERE L."TenantId" = ${TenantId} AND L."Status" = 'open' AND L."OwnerId" IS NOT NULL
      AND L."ExpectedCloseDate" BETWEEN GREATEST(${PeriodStart}::date, ${SnapshotDate}::date) AND ${PeriodEnd}::date
    GROUP BY L."TenantId", L."OwnerId", L."TeamId", L."ForecastCategory", L."Currency"
    ON CONFLICT ("TenantId", "SnapshotDate", "PeriodStart", "OwnerId", "TeamId", "Category", "Currency") DO NOTHING`)
}
```

Open deals count from today (tenant zone) to the period end, so overdue close dates stay out of every period, in the live view and in snapshots. `ROUND` on `numeric` is half away from zero, which equals half-up for non-negative amounts. Sums come back as strings and are turned into `bigint` with `BigInt()`, never `Number()`. The snapshot job runs per tenant with the tenant id in its payload.

## Verify

- [ ] `[M]` EGP and USD deals appear as two totals, never one.
- [ ] `[S]` Weighted total of three deals equals the hand-computed group rounding.
- [ ] `[S]` Running the snapshot twice leaves one row per owner, team, category and currency.
- [ ] `[S]` Moving a deal's close date out of the period shows in the next slippage report.
- [ ] `[A]` Converted totals change only when a new dated rate is added, never on read.

## Pitfalls

- **Forecast recomputed from today's deals for past weeks** → "what we said" is lost and accuracy is meaningless → snapshots.
- **Managers editing reps' categories** → reps' own view disappears and accountability blurs → separate submissions.
- **Weighted value rounded per deal in JS floats** → totals off by many piasters → `numeric` sum, one rounding.

## Related

`domains/crm/leads-pipeline.md` · `domains/crm/sales-targets.md` · `domains/crm/territories-teams.md` · `backend/reporting/report-snapshots.md` · `backend/reporting/fiscal-calendars.md` · `backend/data/money.md`
