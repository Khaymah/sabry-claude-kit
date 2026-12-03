# Capacity planning

- **Situation:** "how many orders per minute can our server take", "will we survive White Friday / Ramadan / salary week", "when do we need a bigger server or a second one", a client asking how many users the system supports, onboarding a client ten times bigger than the current biggest, planning hardware for next year, a provider rate limit that will be hit at peak.
- **Skip when:** testing a number you already have (`quality/testability/load-tests.md`); disk and RAM for data growth (`quality/performance/database-sizing.md`); the monthly bill (`devops/hosting-cost-control.md`); latency targets per route (`quality/performance/api-latency-budgets.md`). A prototype with a handful of users.
- **Decision:** capacity is a written model, not a feeling: for each resource (API CPU, database time, pool connections, worker drain, provider rate limits) the measured cost per request or business unit is multiplied by the forecast peak (busiest 15 minutes today × growth × event multiplier) and compared with 70% of that resource's ceiling; the first resource to cross it is the bottleneck, and each bottleneck has a written scale step with its lead time, taken before the forecast says it is needed; the model is updated monthly and four weeks before known peaks, then confirmed by a load test at the forecast. The 70% ceiling and multipliers are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Before launch or a known event: measured peak, per-resource ceiling, bottleneck named, scale step written |
| Standard | Production with growth: monthly cost per unit from metrics, 6-month forecast, provider limits and queues in the model, load test at the forecast |
| Advanced | Big tenants or contractual capacity: per-tenant model, weekly headroom report with a 60% alert, onboarding review for large clients |

## Rules

### Minimum — always, never cut

- Plan on the busiest 15 minutes, never the daily average (requests per day ÷ 86,400 hides a 5–10× evening peak).
- Every resource gets a usable ceiling of 70%: API CPU per process (Bun runs JavaScript on one thread), database CPU and time, pool connections, worker throughput, memory, and every provider's rate limit (SMS, payment gateway, maps).
- Connections needed = requests per second × database seconds per request (Little's law), kept below the pool budget (`quality/performance/connection-pooling.md`); a query that gets 5× slower needs 5× the connections.
- The first resource to cross its ceiling is the bottleneck; write its scale step and lead time: bigger VPS (minutes plus a restart), another API process on the same VPS, workers on their own VPS, database on its own server, a replica for reports (days).
- Hostile traffic is not capacity: floods are capped per IP, user and tenant before the app (`devops/cloudflare-ddos-waf.md`, `backend/reliability/rate-limit.md`), and the model covers legitimate traffic only.

### Standard — adds

- Cost per unit from production, monthly: CPU ms and database ms per request (delta of `pg_stat_statements` total time over the request count of the same window), jobs and SMS per order, bytes per page.
- Forecast 6 months: today's peak × monthly growth compounded × event multiplier from last year's same event (default × 3 for a sale, × 2 for Ramadan evenings); coinciding events multiply.
- Queues in the model: jobs per business unit × peak units ≤ drain rate at 70% (`quality/performance/queue-throughput.md`); critical classes sized separately (`backend/reliability/job-priorities.md`).
- Review monthly and four weeks before known peaks (White Friday, Ramadan and Eid, salary days at month end, school start); scale steps with lead time over two weeks start then.
- Confirm with a load test at the forecast peak on a production-shaped copy (`quality/testability/load-tests.md`); a gap between model and test updates the model.

### Advanced — adds

- Per-tenant cost model for the biggest tenants; a prospect larger than 3× the current biggest triggers a capacity review before the contract, with per-tenant caps (`backend/reliability/tenant-fairness-noisy-neighbour.md`).
- A weekly headroom report per resource with an alert at 60%, kept with the release metrics.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 430,000 requests a day (5 req/s average) but 60 req/s between 21:00 and 21:15 | The plan uses 60 req/s; the average would have shown 10× headroom that does not exist |
| White Friday forecast × 4: database CPU reaches 70% at × 2.5 | Bottleneck named four weeks ahead: dashboards moved to summary tables and the database VPS resized two weeks before; load test at × 4 passes |
| SMS provider allows 50/s; OTP plus order SMS at peak need 80/s | Caught by the model: non-critical SMS deferred to a bulk class, OTP keeps reserved capacity, a second provider contracted if needed |
| 400 req/s × 12 ms of database time per request | About 5 connections busy on average; a regression to 60 ms needs 24, more than a 20-connection pool, so p95 query time is a capacity input |
| One Bun process at 70% CPU on a 4-core VPS | A second process on the same VPS behind Nginx before a bigger VPS; processes up to cores − 1 with the database on the same box |
| Attacker: a bot flood at 10× normal traffic | Absorbed by edge and per-IP limits (`429`); the plan is not resized for it; capacity for real users stays inside the model |
| Prospect with 10× the orders of the biggest current tenant | Per-tenant model shows the pool and worker limits it would hit; caps and a scale step are agreed before signing |
| Salary day falls in the last week of Ramadan | Multipliers combined (× 2 × 1.5 = × 3); the plan for that week uses × 3 |
| Data at 100×: traffic grows 100× over two years | Each step triggered by its threshold in order: more processes, bigger VPS, separate database, replica for reports, partitioned big tables; none taken before its threshold |
| Twice / parallel: a peak arrives while a nightly batch still runs | The batch is in the model as a resource consumer and is throttled under pressure (`quality/performance/batch-job-throughput.md`), so it cannot take the headroom planned for users |

## Example — Standard, capacity model in TypeScript

```ts
type TResource = { Name: string; CostPerUnit: number; Capacity: number }

export function Headroom(PeakUnitsPerSecond: number, Resources: TResource[], Ceiling = 0.7) {
  return Resources.map((R) => ({
    Name: R.Name,
    Utilisation: Math.round(((PeakUnitsPerSecond * R.CostPerUnit) / R.Capacity) * 100) / 100,
    MaxUnitsPerSecond: Math.floor((R.Capacity * Ceiling) / R.CostPerUnit),
  })).sort((A, B) => A.MaxUnitsPerSecond - B.MaxUnitsPerSecond)
}

export const ForecastPeak = (PeakToday: number, MonthlyGrowth: number, Months: number, EventMultiplier: number) =>
  PeakToday * (1 + MonthlyGrowth) ** Months * EventMultiplier

const Peak = ForecastPeak(60, 0.08, 6, 3)
const Plan = Headroom(Peak, [
  { Name: "ApiCpuMs", CostPerUnit: 6, Capacity: 1_000 * 3 },
  { Name: "DbTimeMs", CostPerUnit: 12, Capacity: 1_000 * 4 },
  { Name: "DbConnections", CostPerUnit: 0.012, Capacity: 20 * 3 },
  { Name: "SmsPerSecond", CostPerUnit: 0.05, Capacity: 50 },
])
```

```sql
SELECT now() AS "At", sum(total_exec_time)::bigint AS "TotalExecMs", sum(calls) AS "Calls" FROM pg_stat_statements;
```

`Peak` is about 286 requests/s for 60 today, 8% monthly growth, 6 months and a × 3 event. Each resource's cost comes from production: API CPU ms per request from process CPU time over the request count, database ms per request from two snapshots of the SQL above an hour apart divided by the requests in that hour, connections as database seconds per request. Capacity is 3 API processes × 1,000 ms of CPU per second, 4 database cores, 3 pools of 20. The first row of `Plan` is the bottleneck: here `DbTimeMs` (233 requests/s at 70%), so the database is the first scale step. The model and its inputs live in `Plan/` next to the dated forecast.

Other stacks: the same arithmetic in a spreadsheet; managed platforms replace "bigger VPS" with instance classes, but the per-resource ceilings and provider limits stay.

## Verify

- [ ] `[M]` The plan states the busiest-15-minute rate, its date, and the source of that number.
- [ ] `[M]` Every resource in the model has a cost per unit, a ceiling and a named scale step with lead time.
- [ ] `[S]` A load test at the forecast peak met the latency budgets and stayed under 70% on each resource; differences from the model are recorded.
- [ ] `[S]` Calendar reminders exist four weeks before each known peak.
- [ ] `[A]` The weekly headroom report exists and its 60% alert fired at least once in staging.

## Pitfalls

- **Planning on daily averages** → the server falls over at 9 pm → busiest 15 minutes.
- **Only CPU and RAM in the plan** → the SMS provider or the pool is the real limit → every resource, providers included.
- **Scaling when the alert fires** → a resize during the peak → act on the forecast, ahead of lead time.
- **Bigger server for a slow query** → the cost per unit was the problem → fix the query first (`quality/performance/slow-query-triage.md`).

## Related

`quality/testability/load-tests.md` · `quality/performance/database-sizing.md` · `quality/performance/api-latency-budgets.md` · `devops/hosting-cost-control.md` · `quality/performance/connection-pooling.md` · `quality/performance/queue-throughput.md` · `quality/observability/metrics.md` · `quality/performance/batch-job-throughput.md`
