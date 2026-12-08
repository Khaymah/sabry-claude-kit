# Data quality checks for reporting

- **Situation:** "the morning report says zero sales yesterday but we had sales", duplicated rows after an import or sync, a summary table that drifted from the orders, nulls in required fields from an integration, "check the numbers before they go to the owner", a sync that broke silently for a week.
- **Skip when:** the problem is validation of a single request (`backend/api/request-validation.md`); this file is about checks on stored and derived data that reports read.
- **Decision:** each reporting dataset declares its checks in code (freshness, volume, uniqueness of natural keys, required fields, referential integrity, and reconciliation of every derived total against its source through the same metric definition); a job runs them after each load or recompute and on a schedule, stores each result, holds snapshots and scheduled reports for a tenant and period while a blocking check fails, and opens one deduplicated incident per failing check and tenant. Severities and thresholds are defaults when the project has none; tenant isolation of results and the hold on publishing are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Daily summaries or scheduled reports exist: freshness and reconciliation checks |
| Standard | Imports, syncs or CDC feed reports: uniqueness, required fields, volume, holds, incidents |
| Advanced | A warehouse with many models: dbt tests or a checks framework, lineage, check SLAs |

## Rules

### Minimum — always, never cut

- Checks live next to the dataset (`Reports/Checks.ts`): `Key`, `Dataset`, `Severity` (`Block` or `Warn`), a SQL query returning one number per tenant, and the pass rule.
- Reconciliation uses the metric module on both sides: `DailySales` for day D equals the source metric for day D (`backend/reporting/report-definitions.md`), per tenant and currency, exact for integers.
- Freshness: the newest `ComputedAt` or load time is within the dataset's target (default 2× its schedule).
- A check is one grouped query across tenants (`GROUP BY "TenantId"`), never one query per tenant, and reads only the period just loaded through an index on the date column.
- Results are stored: `DataQualityResults (Id, CheckKey, TenantId, PeriodKey, Subject, RunAt, Value, Expected, Status, SampleIds)` (`Subject` is the currency, table or branch the number is about); `SampleIds` holds at most 10 row ids and never names, phones or amounts of a person.
- A failing `Block` check holds snapshots and scheduled reports for that tenant and period (status `HeldByDataQuality`, `backend/reporting/scheduled-reports.md`); they go out after a re-run passes. `Warn` never blocks.
- A tenant's results are visible only to that tenant's admins; cross-tenant results only on platform-admin endpoints.

### Standard — adds

- Uniqueness of natural keys in fact tables (one row per `OrderId`, per `EventId`) and required fields (`TenantId`, `Currency`, the metric's date column) after every import or sync.
- Volume: today's row count against the median of the same weekday over 4 weeks; outside ±50% → `Warn` (holidays from the tenant calendar are excluded, `backend/reporting/metric-anomaly-alerts.md`).
- Referential integrity for rows loaded without foreign keys (synced or CDC data): order lines whose order is missing.
- Incidents: one open `DataQualityIncidents` row per `(CheckKey, TenantId)` (partial unique index `WHERE "ResolvedAt" IS NULL`), notified once on open and once on resolve, auto-resolved after two passing runs.
- A new check starts with a baseline run: existing violations are recorded as `KnownIssue` with a count and a fix ticket, not paged hourly.
- Checks run on the reporting role or replica with `statement_timeout` (default 60 s); full-history checks run weekly off-peak.

### Advanced — adds

- In a dbt warehouse, the same checks as dbt tests (`unique`, `not_null`, `relationships`, `accepted_values`) with severity mapped to `Block` or `Warn`.
- Lineage: a failing source check marks every downstream dataset `Suspect` until it passes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Summary job failed; `DailySales` empty for yesterday, `Orders` has 300 paid | Reconciliation fails (`Block`); the 07:00 report is held, the owner of the dataset is alerted; sent after the recompute passes |
| Branch closed for Eid; zero orders yesterday | Reconciliation passes (source also zero); volume check is excluded by the holiday row or warns only; nothing is held |
| Import duplicated 2,000 orders with the same `OrderNumber` | Uniqueness fails with 10 sample ids; snapshots for the affected days held |
| Sync feeds order lines whose orders are missing | Integrity check `Warn` with counts; reports state "data incomplete" for that day |
| A check fails every hour for 3 days | One open incident, one notification on open and one on resolve, not 72 alerts |
| New "Currency not null" check finds 30,000 old nulls | Baseline `KnownIssue` with the count; a migration backfills; no paging storm |
| Tenant admin requests check results with another tenant's incident id | `404 INCIDENT_NOT_FOUND` |
| Alert email for a failing check | Check name, tenant, period, counts and a login link; no customer names, phones or amounts |
| Data at 100×: 5,000 tenants, 50M orders | One grouped query per check over yesterday's index range `(TenantId, PaidAt)`, not 5,000 queries; finishes within the freshness budget |
| Twice / parallel: two loads finish together and both trigger the checks | Advisory lock per `(CheckKey, PeriodKey)`; the second waits and re-runs on the newer data; the open incident stays one row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Checks: TCheck[] = [{
  Key: "DailySales.MatchesOrders",
  Dataset: "DailySales",
  Severity: "Block",
  Query: (Day: string) => sql`
    SELECT coalesce(S."TenantId", O."TenantId") AS "TenantId", coalesce(S."Currency", O."Currency") AS "Subject",
      coalesce(S."Minor", 0)::text AS "Value", coalesce(O."Minor", 0)::text AS "Expected"
    FROM (SELECT "TenantId", "Currency", sum("SalesMinor") AS "Minor" FROM "DailySales" WHERE "Day" = ${Day}::date GROUP BY "TenantId", "Currency") S
    FULL JOIN (SELECT O."TenantId", O."Currency", sum(O."TotalMinor" - O."TaxMinor") AS "Minor" FROM "Orders" O JOIN "Tenants" Z ON Z."Id" = O."TenantId"
      WHERE O."PaidAt" >= (${Day}::date)::timestamp AT TIME ZONE Z."TimeZone" AND O."PaidAt" < (${Day}::date + 1)::timestamp AT TIME ZONE Z."TimeZone"
        AND O."Status" IN ('Paid', 'Shipped', 'Delivered') AND O."IsDeleted" = false
      GROUP BY O."TenantId", O."Currency") O ON O."TenantId" = S."TenantId" AND O."Currency" = S."Currency"`,
  Pass: (R) => R.Value === R.Expected,
}]

export async function RunCheck(Check: TCheck, Day: string) {
  await db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`Check:${Check.Key}:${Day}`}))`)
    const Rows = await Tx.execute<{ TenantId: string; Subject: string; Value: string; Expected: string }>(Check.Query(Day))
    for (const Failed of Rows.filter((R) => !Check.Pass(R))) {
      const [Opened] = await Tx.insert(DataQualityIncidents).values({ CheckKey: Check.Key, TenantId: Failed.TenantId, PeriodKey: Day, Severity: Check.Severity })
        .onConflictDoNothing({ target: [DataQualityIncidents.CheckKey, DataQualityIncidents.TenantId], where: sql`"ResolvedAt" IS NULL` })
        .returning({ Id: DataQualityIncidents.Id })
      if (Opened) await Enqueue(Tx, Failed.TenantId, "NotifyDataQuality", { IncidentId: Opened.Id })
    }
    if (Rows.length) await Tx.insert(DataQualityResults).values(Rows.map((R) => ({ CheckKey: Check.Key, TenantId: R.TenantId, PeriodKey: Day, Subject: R.Subject, Value: R.Value, Expected: R.Expected, Status: Check.Pass(R) ? "Pass" : "Fail" })))
  })
}
```

The source side repeats the `PaidSales` filter for readability; in code both sides import it from the metric module so a definition change cannot break the check. The `FULL JOIN` catches both a missing summary and a summary row with no source. Day bounds use each tenant's own zone inside SQL, so one query serves every tenant. Scheduled reports and snapshot builds read the open `Block` incidents for their tenant and period before running. The insert of results is one multi-row statement (skipped when no tenant has rows, since an empty `values([])` throws); for thousands of tenants it is chunked by 1,000. Each tenant's bounds become an index range on `(TenantId, PaidAt)` through a nested loop over `Tenants` (checked with `EXPLAIN` on PG16). Auto-resolve runs in the same job after two passing runs.

Other stacks: dbt tests, Soda or Great Expectations in a warehouse; the hold-and-incident flow stays in the app.

## Verify

- [ ] `[M]` Deleting a `DailySales` row in a test makes the reconciliation fail and holds that day's report.
- [ ] `[M]` A failing check for tenant A does not hold tenant B's report.
- [ ] `[S]` A check failing for 3 runs leaves one open incident and one notification.
- [ ] `[S]` A new check with old violations opens a `KnownIssue`, not alerts.
- [ ] `[A]` A failing source test marks the downstream models `Suspect`.

## Pitfalls

- **Checks that compare with a second, hand-written metric** → false alarms or false passes → the metric module on both sides.
- **One query per tenant** → the check run takes hours → grouped queries.
- **Alerting on every failing run** → alerts ignored → one incident per check and tenant.
- **Sample rows with customer data in alerts** → personal data in email → ids only.

## Related

`backend/reporting/report-definitions.md` · `backend/reporting/dashboards-kpis.md` · `backend/reporting/scheduled-reports.md` · `backend/reporting/report-snapshots.md` · `backend/reporting/etl-pipelines.md` · `quality/observability/alerting.md`
