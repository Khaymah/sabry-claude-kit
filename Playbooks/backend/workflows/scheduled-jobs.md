# Scheduled jobs at local times

- **Situation:** "send the daily report at 8 am", nightly close of the day, monthly invoices on the 1st, expire reservations every minute, reminders before due dates, "the job ran twice", "yesterday's report is missing because the server was down", a job still running when the next one starts.
- **Skip when:** nothing runs on a clock; work happens only in response to events (`backend/reliability/background-jobs.md` covers queues, retries and the scheduler itself).
- **Decision:** every schedule is a queue cron with an explicit zone (`Africa/Cairo` or the tenant's), and each run works on a named period (`PeriodKey` = the local day, hour or month it is for), recorded with a unique key so a period is done exactly once; a run catches up every missed period since the last completed one, and runs of one schedule never overlap. Names and limits are defaults when the project has none, and the owner's or project's existing ones win; idempotency per period and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few schedules, one zone, one server |
| Standard | Per-tenant work, reports and billing by day or month, several instances |
| Advanced | Tenants in several zones, thousands of tenants per run, missed-run alerts with SLAs |

## Rules

### Minimum — always, never cut

- Schedules live in the queue (`Boss.schedule(Name, Cron, Data, { tz: "Africa/Cairo" })`), stored once in the database; never `node-cron` or `setInterval` in every app instance, never system cron calling an HTTP endpoint.
- The run computes its window from its `PeriodKey` and the zone (`backend/data/time-zones.md`), never from "now minus 24 hours".
- `JobRuns(Name, TenantId, PeriodKey, Status, StartedAt, FinishedAt)` with a unique `(Name, TenantId, PeriodKey)` declared `NULLS NOT DISTINCT` (PostgreSQL 15+; on older versions store a fixed platform id instead of `NULL`), since platform-wide runs have no tenant and plain unique indexes treat `NULL`s as different; the run claims its period with `INSERT … ON CONFLICT DO NOTHING RETURNING`, so a second run for the same period does nothing. `Status` is `Running`, `Done`, or `Paused` for a window-limited job that saved its checkpoint when its window closed (`quality/performance/cron-batch-windows.md` resumes it with a conditional `Paused → Running`).
- One run per schedule at a time: the queue created with `policy: "singleton"` (one active job) or `pg_try_advisory_xact_lock(hashtext(Name))`; a run that cannot take the lock exits and logs.
- Business days and holidays come from a table (Egypt: Friday–Saturday weekend, official holidays and Ramadan hours vary by year), never from a hardcoded list.

### Standard — adds

- Catch-up: each run lists the periods from the last `Done` period up to the latest due one (capped, default 7 days) and processes the missing ones in order; a start after downtime fills the gap.
- Per-tenant work is fanned out: the dispatcher enqueues one job per tenant with `singletonKey = Name:TenantId:PeriodKey` on a queue created with `policy: "exclusive"` (in pg-boss 10+ a `singletonKey` deduplicates only on `short`, `singleton`, `stately` or `exclusive` queues, never on the default `standard`), in chunks of 1,000, spread with `startAfter` jitter over a window instead of all at 03:00.
- Avoid local times between 23:00 and 01:00 for daily schedules: Egypt switches clocks at midnight (spring: 00:00 → 01:00 on the last Friday of April; autumn: 24:00 → 23:00 on the last Thursday of October), so those times are skipped or repeated. These dates are the 2023+ rule as of tzdata 2026; Egypt sets them by decree, so take them from the runtime's up-to-date tzdata, never from code. Prefer 02:00–05:00 Cairo for nightly work.
- Monthly work runs on the 1st for the previous month, not on "the last day"; the period key is the month (`2026-11`).
- A "run now" admin action uses the same job and period claim, so it cannot double a scheduled run.
- Each run has an expected completion time; not `Done` by then → alert (`quality/observability/alerting.md`).
- Suspended or deleted tenants are skipped and their period marked `Skipped`.

### Advanced — adds

- Tenants in several zones: the dispatcher runs hourly and selects tenants whose local hour equals the target hour.
- Long runs checkpoint inside the period (last processed id), so a deploy or crash resumes instead of restarting.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Server down 02:00–05:00, daily job scheduled at 03:00 | The next run (or a start-up catch-up) finds `2026-12-02` not `Done` and runs it once |
| Daily report at 00:30 on the last Friday of April | 00:30 does not exist that day; the cron library skips or shifts it; catch-up by `PeriodKey` still produces the day once. Better: schedule at 02:30 |
| Job at 23:30 on the last Thursday of October | 23:30 happens twice; the second run finds the period claimed and does nothing |
| "Yesterday" report runs at 02:00 Cairo (23:00 UTC the day before in summer, 00:00 UTC in winter) | Window = local day bounds of the `PeriodKey`; a UTC-date window would shift it |
| Hourly job takes 70 minutes | The next tick cannot start while it runs (a `singleton` queue holds it until the first finishes; an advisory lock makes it exit); the hour's `PeriodKey` is still processed once by that run or the next catch-up; never two at once |
| Three app instances started with the schedule code | The schedule row is stored once; one job per tick, not three |
| Admin presses "run now" during the scheduled run | Same `singletonKey` and period claim: `409 JOB_RUNNING` or a no-op, never a second report |
| Monthly invoices on a 31-day month and February | Run on the 1st at 03:00 for `PeriodKey` of the previous month; no `28-31` cron tricks |
| Tenant changes their zone from Cairo to Riyadh | Periods already `Done` stay; the next period uses the new zone; no day is processed twice (key is the local date) |
| Data at 100×: 10k tenants, nightly | Dispatcher reads missing periods and enqueues per-tenant jobs one chunk of 1,000 at a time (one query and one batch insert per chunk), concurrency below the DB pool, jitter over 60 minutes; each tenant job is small and idempotent |
| Twice / parallel: the same period delivered to two workers | The unique `(Name, TenantId, PeriodKey)` claim lets one insert win; the other returns without work |

## Example — Standard, Bun + pg-boss + Drizzle

```ts
export async function StartSchedules() {
  await Boss.createQueue("DailyReport.Dispatch", { policy: "singleton" })
  await Boss.createQueue("DailyReport.Tenant", { policy: "exclusive", retryLimit: 5, retryBackoff: true })
  await Boss.schedule("DailyReport.Dispatch", "30 3 * * *", {}, { tz: "Africa/Cairo" })
  await Boss.work("DailyReport.Dispatch", async () => DispatchDailyReport(SystemClock.Now()))
  await Boss.work("DailyReport.Tenant", async ([Job]) => RunDailyReport(Job.data.TenantId, Job.data.PeriodKey))
}

export async function DispatchDailyReport(Now: Date) {
  for await (const Chunk of ActiveTenantChunks(1000)) {
    const Missing = await MissingDays("DailyReport", Chunk, Now, 7)
    if (!Missing.length) continue
    await Boss.insert("DailyReport.Tenant", Missing.map(({ TenantId, PeriodKey }) => ({
      data: { TenantId, PeriodKey },
      singletonKey: `DailyReport:${TenantId}:${PeriodKey}`,
      startAfter: new Date(Now.getTime() + Math.floor(Math.random() * 3_600_000)),
    })))
  }
}

export async function RunDailyReport(TenantId: string, PeriodKey: string) {
  const [Claimed] = await Db.insert(JobRuns).values({ Name: "DailyReport", TenantId, PeriodKey, Status: "Running" })
    .onConflictDoNothing().returning({ Id: JobRuns.Id })
  if (!Claimed) return
  const Zone = await TenantZone(TenantId)
  await BuildAndSendReport(TenantId, DayBounds(PeriodKey, Zone))
  await Db.update(JobRuns).set({ Status: "Done", FinishedAt: sql`now()` }).where(and(eq(JobRuns.Id, Claimed.Id), eq(JobRuns.TenantId, TenantId)))
}
```

`MissingDays` is one query per chunk of 1,000 tenants (each tenant's local dates from the last `Done` period up to yesterday, at most 7, joined against `JobRuns` with `inArray`), and `Boss.insert` enqueues the chunk in one round trip, so 10k tenants cost 10 queries and 10 inserts, not 10k of each. A run that crashes leaves `Running`; a sweeper resets `Running` rows older than the run's timeout so the next dispatch retries them, and the report step itself is idempotent per period. Written for pg-boss 12 (`import { PgBoss } from "pg-boss"`); `tz` on `schedule`, `policy` and `deadLetter` on `createQueue` exist since 10. On an older major, check the option names.

Other stacks: `graphile-worker` crontab with `?fill=` for catch-up; Laravel scheduler with `->timezone('Africa/Cairo')->withoutOverlapping()->onOneServer()`.

## Verify

- [ ] `[M]` `grep -rn "node-cron\|setInterval\|cron.schedule" src/` finds no business schedules.
- [ ] `[M]` Running the tenant job twice for one period sends one report.
- [ ] `[S]` Stopping the worker over the scheduled time and starting it later produces the missed day once.
- [ ] `[S]` With the clock injected at the October DST change, the 23:30 schedule produces one run per period.
- [ ] `[S]` Two dispatchers started together enqueue each tenant-period once.
- [ ] `[A]` A run not done by its deadline raises an alert.

## Pitfalls

- **`WHERE "CreatedAt" > now() - interval '1 day'`** → overlaps or gaps whenever the run is late → window from `PeriodKey`.
- **In-process cron in a multi-instance app** → the job runs once per instance → queue schedule.
- **No catch-up** → a reboot silently loses a day's report or billing → missing periods since the last `Done`.
- **Every tenant at 03:00:00** → load spike and provider rate limits → jitter.

## Related

`backend/reliability/background-jobs.md` · `backend/data/time-zones.md` · `backend/data/concurrency.md` · `quality/observability/alerting.md` · `quality/reliability/graceful-shutdown.md` · `backend/reporting/scheduled-reports.md`
