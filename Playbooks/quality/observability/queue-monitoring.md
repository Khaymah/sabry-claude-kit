# Queue and background job monitoring

- **Situation:** "emails arrive an hour late", OTPs that never come, "the worker died on Friday and nobody noticed until Sunday", a nightly job that silently stopped running, outbox rows piling up, how many jobs are waiting, a queue dashboard, alerts on pg-boss.
- **Skip when:** no queue, outbox or scheduled job exists. What happens to a job after its retries run out (dead letters, replay) is `backend/reliability/retries-dead-letters.md`; queue design is `backend/reliability/background-jobs.md`; sizing workers and draining big backlogs faster is `quality/performance/queue-throughput.md`.
- **Decision:** every queue exposes four numbers per queue name: ready depth, age of the oldest ready job, age of the oldest active job and failed count, plus the outbox's pending count and oldest age; alerts fire on **age against the queue's own target**, never on depth alone, and every scheduled job also pings an external heartbeat on success, because a schedule that stopped produces an empty, healthy-looking queue. Metric names, targets and thresholds are defaults when the project has none; tenant isolation of any per-tenant view and bounded labels are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any queue or cron in production: heartbeat per scheduled job, failed jobs visible |
| Standard | User-facing jobs (OTP, emails, webhooks): age alerts per queue, outbox age, queue panel |
| Advanced | Several worker processes, high volume: Prometheus gauges, rate in vs rate out, per-tenant backlog view |

## Rules

### Minimum — always, never cut

- Each scheduled job pings a heartbeat monitor (Healthchecks.io, Better Stack, Uptime Kuma push) at the end of a successful run; the monitor's period is the schedule plus a grace (`quality/observability/alerting.md`).
- Failed jobs are visible somewhere a person looks (admin page or alert); "it is in the jobs table" does not count.
- Queue names are fixed strings chosen in code; a tenant id, user id or file name is never part of a queue name, so metrics and screens stay bounded.

### Standard — adds

- Each queue has an age target in code next to its definition: OTP and payment webhooks 60 s, transactional emails 5 min, exports 15 min, bulk campaigns 2 h; a queue with no target of its own uses its class default from `backend/reliability/job-priorities.md` (Critical 30 s, Interactive 2 min, Bulk 1 h); a per-queue target here overrides it. Alert when the oldest ready job is older than its target for 5 minutes.
- Age is measured from when the job became due (`start_after`), so retries waiting their backoff and jobs scheduled for tomorrow are not "late".
- Alert when a job has been active longer than twice its expected run time (a hung worker holds it until expiry).
- Outbox: alert when the oldest `Pending` row with `AvailableAt <= now()` is older than 2 minutes, and on any `Status = 'Dead'` row (`architecture/events-side-effects.md`).
- Money queues (payment webhooks, refunds, payouts) alert on the first failed job, not on a rate.
- A queue paused by a kill switch (`backend/reliability/kill-switches.md`) has its age alert muted while the switch is on; the switch's own reminder covers it.

### Advanced — adds

- Gauges `queue_depth{name}`, `queue_oldest_age_seconds{name}`, `queue_active_oldest_seconds{name}`, `queue_failed{name}`, `outbox_pending`, `outbox_oldest_age_seconds` (the `queue_depth` name is from `quality/observability/metrics.md`), plus `jobs_total{name,outcome}` and `job_duration_seconds` from the worker.
- The gauges are global numbers read from the database, so they are exported by one process (the worker's internal port), or every instance exports them and queries use `max by (name)`, never `sum`.
- Capacity alert: for 30 minutes, jobs created per minute exceed jobs completed per minute and the oldest age keeps rising: add workers within the pool budget (`quality/performance/connection-pooling.md`) or find the slow dependency.
- Per-tenant backlog (who is filling the queue) is an on-demand SQL view for operators, never a metric label (`backend/reliability/tenant-fairness-noisy-neighbour.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Worker process crashed; 3 OTP jobs waiting | Depth 3 looks harmless; the oldest age passes 60 s and the alert fires within 6 minutes |
| Nightly report scheduler stopped (cron removed in a deploy) | Queue empty, age 0, dashboards green; the missing heartbeat alerts after period + grace |
| Retry job waiting its 8-minute backoff | Not counted as late: age starts at its `start_after` |
| Worker hangs inside a provider call with no timeout | `queue_active_oldest_seconds` passes twice the expected run time and alerts; the fix is the timeout (`quality/reliability/timeouts-retries.md`) |
| Outbox poller dead while pg-boss queues are empty | `outbox_oldest_age_seconds` passes its 2-minute target and alerts within 7 minutes (target plus the 5-minute `for`); queue alerts alone would never see it |
| Tenant admin opens "my jobs" with another tenant's job id | Rows filtered by `TenantId` from the session; the foreign id → `404`; payloads show ids only, never another tenant's data |
| Attacker triggers 10,000 exports to hide behind the queue | Per-user in-flight limit answers `429` first (`quality/reliability/backpressure.md`); the export queue's age alert shows the backlog, the per-tenant view shows who |
| Data at 100×: 5M completed jobs kept, 200 queues | The query reads live states only through pg-boss's partial index on `(name, state, blocked, start_after)`, grouped once for all queues; cached 15 s, so a scrape costs one query |
| Twice / parallel: two Prometheus servers scrape at the same moment | Both await the same in-flight read; one query per 15 s per process |
| A queue drained 10,000 jobs in a burst after an outage | Age falls to zero; jobs created vs completed rates show recovery; no alert fires on depth during the drain |

## Example — Advanced, Bun + pg-boss 12 + prom-client

```ts
type TQueueRow = { Name: string; Ready: number; OldestReady: number | null; OldestActive: number | null; Failed: number }

let Cached: { At: number; Rows: Promise<TQueueRow[]> } | undefined

function ReadQueues() {
  if (Cached && performance.now() - Cached.At < 15_000) return Cached.Rows
  const Rows = db.execute<TQueueRow>(sql`
    SELECT name AS "Name",
      count(*) FILTER (WHERE state IN ('created', 'retry') AND start_after <= now())::int AS "Ready",
      extract(epoch FROM now() - min(start_after) FILTER (WHERE state IN ('created', 'retry') AND start_after <= now()))::int AS "OldestReady",
      extract(epoch FROM now() - min(started_on) FILTER (WHERE state = 'active'))::int AS "OldestActive",
      count(*) FILTER (WHERE state = 'failed')::int AS "Failed"
    FROM jobs.job
    WHERE state IN ('created', 'retry', 'active', 'failed')
    GROUP BY name`).then((R) => [...R])
  Cached = { At: performance.now(), Rows }
  Rows.catch(() => { Cached = undefined })
  return Rows
}

function QueueGauge(Name: string, Help: string, Pick: (R: TQueueRow) => number | null) {
  return new Gauge({
    name: Name, help: Help, labelNames: ["name"], registers: [Metrics],
    async collect() {
      const Rows = await ReadQueues()
      this.reset()
      for (const R of Rows) this.set({ name: R.Name }, Pick(R) ?? 0)
    },
  })
}

QueueGauge("queue_depth", "Jobs due and waiting", (R) => R.Ready)
QueueGauge("queue_oldest_age_seconds", "Seconds the oldest due job has waited", (R) => R.OldestReady)
QueueGauge("queue_active_oldest_seconds", "Seconds the longest running job has run", (R) => R.OldestActive)
QueueGauge("queue_failed", "Failed jobs kept by pg-boss", (R) => R.Failed)
```

```yaml
- alert: QueueLate
  expr: max by (name) (queue_oldest_age_seconds) > on (name) max by (name) (queue_age_target_seconds)
  for: 5m
```

`jobs` is the schema passed to `PgBoss` in `backend/reliability/background-jobs.md`; the `job` table columns used here (`name`, `state`, `start_after`, `started_on`) are stable across pg-boss 10–12, but check them on the installed major. `queue_age_target_seconds{name}` is a static gauge set at boot from each queue's target. pg-boss 12 also returns counts from `Boss.getQueues()`; the SQL keeps the numbers identical across majors. The outbox gauges follow the same pattern over `"Outbox"` with `"Status" = 'Pending' AND "AvailableAt" <= now()` (its partial index `OutboxDue` serves it).

Other stacks: BullMQ exposes `getJobCounts()` and job timestamps for the same four numbers; Laravel Horizon shows wait time per queue and can notify on long waits.

## Verify

- [ ] `[M]` Disable one scheduled job in staging: its heartbeat alert arrives after period + grace.
- [ ] `[M]` Every `createQueue`, `send` and `work` call takes a queue name constant, never a template string with an id (`grep -rn "createQueue\|Boss.send\|Boss.work" Src/`).
- [ ] `[S]` Stop the worker with one OTP job queued: the age alert fires within 6 minutes.
- [ ] `[S]` A retry waiting its backoff does not raise the age gauge.
- [ ] `[S]` Stop the outbox poller: the outbox age alert fires within 7 minutes.
- [ ] `[A]` With three instances exporting, the dashboard shows the same depth as one (`max`, not `sum`).

## Pitfalls

- **Alerting on depth > 1,000** → a dead worker with 5 waiting jobs never alerts, a healthy burst does → age against a target.
- **Age from `created_on`** → every retry and scheduled job looks late → age from when it became due.
- **Tenant id in the queue name** → thousands of series and screens nobody can read → fixed names, tenant in the payload.
- **Only watching the queue** → a stopped scheduler or a dead outbox poller looks perfect → heartbeats and outbox age.

## Related

`backend/reliability/background-jobs.md` · `backend/reliability/retries-dead-letters.md` · `quality/performance/queue-throughput.md` · `architecture/events-side-effects.md` · `quality/observability/metrics.md` · `quality/reliability/backpressure.md`
