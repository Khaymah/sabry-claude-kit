# Business metric anomaly alerts

- **Situation:** "tell me when sales drop suddenly", no orders in the last hour, payments failing while checkouts continue, refunds spiking, signups dropping, alerts to the owner or branch manager on WhatsApp or email, "it alerted every Friday", "it alerted on Eid", "500 alerts because a job was stuck".
- **Skip when:** the alert is about the system (errors, latency, disk): `quality/observability/alerting.md`; a fixed business threshold someone asked for ("stock below 10") is a plain rule, not an anomaly (`domains/inventory/reorder-points.md`).
- **Decision:** an anomaly rule compares the last complete bucket with a seasonal baseline (the same local hour or weekday over the previous 4 weeks, median and median absolute deviation) and fires only when the deviation passes both a statistical and a relative threshold, the baseline is above a minimum volume, and a freshness check of the underlying data passes; incidents are deduplicated per tenant, rule and scope, notified once on open and once on resolve, and muted or re-based on holidays from a dated table. Thresholds, windows and channels are defaults when the project has none; the freshness gate, deduplication and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two critical rules ("no paid orders for 60 minutes in opening hours") |
| Standard | Rules per tenant on hourly rollups, seasonal baselines, holidays, incidents |
| Advanced | Backtesting, feedback on false alarms, forecasting models where measured |

## Rules

### Minimum — always, never cut

- Evaluate complete buckets only: at 10:05 the 09:00–10:00 hour, never the running hour.
- Freshness gate first: if the rollup or source for the bucket is older than its target (`AsOf` < bucket end + allowed lag), raise one pipeline alert and evaluate nothing; a stale job must never become "sales dropped to zero" for every tenant.
- The baseline is the same local hour of the same weekday over the previous 4 weeks (local wall clock, so a DST change does not shift it); fewer than 3 usable weeks → no evaluation (new tenants).
- Fire when `|Value − Median| > K × max(1.4826 × MAD, Floor)` and the relative change exceeds `P` (defaults K = 3, P = 50%), and only when `Median ≥ MinVolume` (default 20 per hour); small tenants use a daily rule instead.
- Holidays and special days come from a dated `HolidayPeriods` table the owner maintains (Eid, Ramadan hours, national holidays, sale days); a rule is muted or uses last year's same holiday as its baseline. Never a fixed list in code.
- Incidents: `AlertIncidents (Id, TenantId, RuleId, ScopeKey, OpenedAt, LastSeenAt, ResolvedAt, Direction, Value, Baseline)` with a partial unique index on `(TenantId, RuleId, ScopeKey) WHERE "ResolvedAt" IS NULL`; a notification goes out only when the insert creates the row, and on resolve after 2 normal buckets.
- Notifications go through the outbox after commit (`backend/reliability/background-jobs.md`) to recipients of the same tenant who hold the report permission for that scope; messages carry figures and a link, never customer names or phones.
- Rules are validated at the edge: `K` 1–10, `P` 10–1,000%, `MinVolume` 1–1,000,000, recipients are user ids of the same tenant → else `400 VALIDATION_FAILED` (a foreign user id → `404 USER_NOT_FOUND`).

### Standard — adds

- Rules read hourly or daily rollups (`backend/reporting/time-series-rollups.md`), never raw events, so evaluating all tenants is one grouped query per metric.
- Critical pair rules: "checkouts started > 20 but paid orders = 0 in the last 30 minutes" ignore quiet hours; others respect the tenant's quiet hours (local time) and are delivered when they end.
- Direction per rule (`Down`, `Up`, `Both`): a spike in refunds alerts; a spike in sales normally does not.
- Each rule can be backtested on 8 weeks of history before it is enabled, showing how many incidents it would have opened.
- Recipients mark an incident "false alarm"; rules with more false alarms than true ones in a month are reviewed.

### Advanced — adds

- Forecast-based baselines (seasonal decomposition, Prophet-style models) only after the median baseline is measured to miss real incidents.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Friday morning sales are low (weekend in Egypt) | Baseline is the previous Fridays' same hour; no alert |
| First day of Eid al-Fitr, sales −80% | Holiday row mutes the rule or uses last year's Eid day; no alert |
| Rollup job stuck for 2 hours | Freshness gate fails: one pipeline alert to the platform on-call; no tenant alerts |
| Small tenant, median 3 orders per hour, 0 this hour | Below `MinVolume`: not evaluated hourly; the daily rule decides |
| Tenant created 10 days ago | Fewer than 3 baseline weeks: not evaluated; the screen says "learning" |
| Drop lasts 5 hours | One incident updated each hour, one notification; resolved after 2 normal hours with one "back to normal" message |
| Cairo DST starts (last Friday of April) | Baseline uses the same local hour of previous Fridays; no false alert from a one-hour shift |
| Rule saved with `K=0`, `MinVolume=-5`, or a recipient from another tenant | `400 VALIDATION_FAILED`; `404 USER_NOT_FOUND` for the foreign recipient |
| Data at 100×: 5,000 tenants × 10 rules every hour | One query per metric reads 5 rollup rows per tenant (the bucket and 4 baseline weeks) through the rollup primary key; the run finishes in seconds |
| Twice / parallel: the evaluator runs twice for the same hour | The open-incident unique index lets one insert win; the second finds the open row and sends nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function EvaluateHourlyRule(Rule: TAnomalyRule, Bucket: Date) {
  const At = Bucket.toISOString()
  const Rows = await ReportDb.execute<{ TenantId: string; Value: number; Median: number; Mad: number }>(sql`
    WITH Active AS (
      SELECT T."Id", T."TimeZone", S."Id" AS "SeriesId" FROM "Tenants" T
      JOIN "Series" S ON S."TenantId" = T."Id" AND S."Key" = ${Rule.SeriesKey}
      WHERE T."IsActive" = true AND T."CreatedAt" <= ${At}::timestamptz - interval '21 days'
        AND NOT EXISTS (SELECT 1 FROM "HolidayPeriods" H WHERE H."TenantId" = T."Id" AND H."Mutes" = true
          AND (${At}::timestamptz AT TIME ZONE T."TimeZone")::date BETWEEN H."StartDay" AND H."EndDay")
    ), Hist AS (
      SELECT T."Id" AS "TenantId", coalesce(R."Count", 0)::float8 AS "Value"
      FROM Active T CROSS JOIN generate_series(1, 4) AS W("N")
      LEFT JOIN "HourlyRollups" R ON R."TenantId" = T."Id" AND R."SeriesId" = T."SeriesId"
        AND R."BucketStart" = ((${At}::timestamptz AT TIME ZONE T."TimeZone") - W."N" * interval '7 days') AT TIME ZONE T."TimeZone"
    ), Med AS (
      SELECT "TenantId", percentile_cont(0.5) WITHIN GROUP (ORDER BY "Value") AS "Median" FROM Hist GROUP BY "TenantId"
    ), Mad AS (
      SELECT H."TenantId", percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(H."Value" - M."Median")) AS "Mad"
      FROM Hist H JOIN Med M ON M."TenantId" = H."TenantId" GROUP BY H."TenantId"
    )
    SELECT T."Id" AS "TenantId", coalesce(R."Count", 0)::float8 AS "Value", M."Median", D."Mad"
    FROM Active T
    JOIN Med M ON M."TenantId" = T."Id" JOIN Mad D ON D."TenantId" = T."Id"
    LEFT JOIN "HourlyRollups" R ON R."TenantId" = T."Id" AND R."SeriesId" = T."SeriesId" AND R."BucketStart" = ${At}::timestamptz
    WHERE M."Median" >= ${Rule.MinVolume}`)
  for (const R of Rows) {
    const Deviation = Math.abs(R.Value - R.Median)
    const Relative = Deviation / R.Median
    const Direction = R.Value < R.Median ? "Down" : "Up"
    if (Deviation <= Rule.K * Math.max(1.4826 * R.Mad, Rule.Floor) || Relative <= Rule.RelativeChange) continue
    if (Rule.Direction !== "Both" && Rule.Direction !== Direction) continue
    await db.transaction(async (Tx) => {
      const [Opened] = await Tx.insert(AlertIncidents).values({ TenantId: R.TenantId, RuleId: Rule.Id, ScopeKey: "All", Direction, Value: R.Value, Baseline: R.Median })
        .onConflictDoNothing({ target: [AlertIncidents.TenantId, AlertIncidents.RuleId, AlertIncidents.ScopeKey], where: sql`"ResolvedAt" IS NULL` })
        .returning({ Id: AlertIncidents.Id })
      if (Opened) await Enqueue(Tx, R.TenantId, "NotifyAnomaly", { IncidentId: Opened.Id })
    })
  }
}
```

The caller runs the freshness gate first (the rollup's newest `ComputedAt` must be after the bucket end plus the allowed lag) and skips the whole rule when it fails. Missing rollup rows count as zero, because rollups store only buckets with data; new tenants are excluded by `CreatedAt`. Each tenant has one `Series` row per metric key (`PaidOrders`, `CheckoutsStarted`), so the rule names a key and the query finds each tenant's series. Counts are cast to `float8` because `bigint` arrives as a string in the driver; the bucket travels as `toISOString()` with `::timestamptz`, since a JS `Date` inside a raw `sql` template makes the postgres driver throw. Query checked on PG16, including the Cairo DST start. Holiday re-basing (last year's Eid) is a second rule variant; this example shows muting. Updating `LastSeenAt` and auto-resolve run in the same job.

Other stacks: Grafana alerting on a business dashboard can run the same median rule; keep the freshness gate and the incident table in the app.

## Verify

- [ ] `[M]` Stopping the rollup job raises one pipeline alert and no tenant alerts.
- [ ] `[M]` A fixture with 4 normal Fridays and a normal Friday hour raises nothing.
- [ ] `[M]` Running the evaluator twice opens one incident and sends one message.
- [ ] `[S]` An Eid day in `HolidayPeriods` mutes the rule.
- [ ] `[S]` A backtest on 8 weeks lists the incidents the rule would have opened.
- [ ] `[A]` A forecast baseline beats the median baseline on recorded incidents before it replaces it.

## Pitfalls

- **Baseline = yesterday** → every Saturday morning alerts against Friday → same weekday and hour.
- **Mean and standard deviation** → one promo day inflates the threshold for a month → median and MAD.
- **No freshness gate** → a stuck job pages every tenant → pipeline alert first.
- **One message per failing evaluation** → muted channels → one incident, open and resolve messages.

## Related

`backend/reporting/time-series-rollups.md` · `backend/reporting/kpi-catalog.md` · `backend/reporting/data-quality-checks.md` · `quality/observability/alerting.md` · `domains/messaging/notifications.md` · `backend/data/time-zones.md`
