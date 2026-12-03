# Batch windows for scheduled heavy work

- **Situation:** the nightly job still runs at 10 am and slows the app, the backup and the recalculation start at the same minute, every tenant's "midnight job" fires at once, a job scheduled at 00:30 Cairo that skipped a day in April, Ramadan nights busier than days, "when should heavy jobs run", a tenant admin pressing "recalculate everything" at noon.
- **Skip when:** making one job fast (chunks, parallel ranges, rows per second: `quality/performance/batch-job-throughput.md`); exactly-once per period, catch-up and overlap of one schedule (`backend/workflows/scheduled-jobs.md`); checkpoints and resume (`backend/reliability/long-jobs-progress-resume.md`); server scripts such as backups and log rotation (`devops/cron-systemd-timers.md`).
- **Decision:** heavy scheduled work runs inside a named batch window read from `SystemSettings` (default 02:00–06:00 `Africa/Cairo`, avoiding the 23:00–01:00 hours that DST skips or repeats), on one calendar that orders jobs by dependency rather than by clock offsets; each job checks the window before every chunk, checkpoints and stops when the window closes, and resumes in the next one; per-tenant jobs are spread across the window by a stable offset per tenant; work started by a user outside the window runs at low priority with a concurrency of 1. Window times and limits are defaults when the project has none; the tenant filter, per-period idempotency and the permission check on manual triggers are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two nightly jobs: fixed window off peak, no overlap with the backup, not scheduled 23:00–01:00 Cairo |
| Standard | Several heavy jobs or many tenants: job calendar with dependencies, window check per chunk, per-tenant spreading, window usage watched |
| Advanced | Jobs that no longer fit a night: incremental processing, Ramadan and seasonal windows, per-tenant zones, priorities across job families |

## Rules

### Minimum — always, never cut

- Heavy jobs (recalculations, exports for all tenants, reindexing, archiving, monthly invoices) are scheduled in the batch window, never during business hours by default.
- Schedules use explicit zones. Local schedules avoid 23:00–01:00 `Africa/Cairo`: Egypt's DST starts at midnight on the last Friday of April (00:00–00:59 does not exist) and ends at midnight on the last Thursday of October (23:00–23:59 happens twice). A job that must run "end of day" uses its `PeriodKey` (`backend/workflows/scheduled-jobs.md`) at 02:00, not 23:59.
- The database backup and `VACUUM`/`ANALYZE` maintenance get their own slot; no heavy app job starts in the same 30 minutes.
- A job that depends on another (sales report after close of day) starts when the first one records its period complete, not "one hour later".
- A manual "run now" trigger checks permission and tenant, is rate-limited (default once per 10 minutes per tenant and job), and is queued like the scheduled run: the same idempotency key per period, never a second parallel run.

### Standard — adds

- One calendar in the repo lists every heavy job: window, expected duration, dependency, owner. A new heavy job is added there in the same pull request.
- Each chunk loop checks the window before starting the next chunk; when the window has closed it saves its checkpoint and ends cleanly; the next window resumes from the checkpoint. A chunk is never killed mid-transaction to meet the window.
- Per-tenant jobs start at `WindowStart + Offset(TenantId)`, where `Offset` is a stable hash of the tenant id modulo the first half of the window, so 3,000 tenants do not all start at 02:00.
- Window usage is measured: each run logs start, end and the share of the window used; above 60% for a week raises a ticket (`quality/observability/alerting.md`), above 100% means the job is resuming into the next night and needs `quality/performance/batch-job-throughput.md` or incremental processing.
- Jobs pause between chunks when the app is under pressure (high p95, pool waiters) even inside the window.
- User-started heavy work during the day goes to a low-priority queue with concurrency 1 (`backend/reliability/job-priorities.md`), so it never competes with checkout traffic.

### Advanced — adds

- Incremental processing: a job reads only rows changed since its last watermark (`UpdatedAt` index or outbox events), so its run time follows the day's changes, not the table size.
- Seasonal windows as dated `SystemSettings` rows (e.g. Ramadan, when traffic runs from iftar to suhoor and the quiet hours move to late morning), confirmed with the owner each year.
- Tenants in other zones get windows in their own zone; the calendar shows them in UTC to catch overlaps.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Daily close job scheduled at 00:30 Cairo, and the night of 23→24 April 2026 jumps from 00:00 to 01:00 | Would skip a day: scheduled at 02:00 with the period key of the previous local day, so it runs every day including the DST nights |
| Job scheduled at 23:30 Cairo on 29 October 2026 (23:00–23:59 happens twice) | Would run twice: avoided by the 02:00 rule; the period key's uniqueness stops a second run anyway |
| 3,000 tenants each with a "nightly summary" | Starts spread over 02:00–04:00 by tenant offset; database load flat instead of one spike at 02:00 |
| Recalculation still running at 06:00 | Finishes its current chunk, saves the checkpoint, stops; resumes at 02:00 the next night; the morning report reads the last complete period, never half-updated numbers |
| Backup starts at 03:00 while archiving runs | Not allowed by the calendar; archiving runs 04:00–06:00 after the backup's measured duration |
| Attacker or impatient tenant admin presses "recalculate" 50 times at noon | First request queues one low-priority job; the next ones within 10 minutes get `429` with `Retry-After`; another tenant's id in the request is `404` |
| Data at 100×: the nightly job grows from 20 minutes to 30 hours | Window usage alert fired months earlier; job converted to incremental (only changed rows), back to minutes per night |
| Twice / parallel: two app servers both fire the 02:00 schedule | The queue's cron runs it once; the period key's unique row makes any second start a no-op (`backend/workflows/scheduled-jobs.md`) |
| Ramadan: peak traffic 20:00–03:00 Cairo | The dated Ramadan window (default 09:00–12:00, confirmed by the owner) is used; a job crossing the change finishes its chunk and resumes in the new window |
| Server down from 01:00 to 07:00 | Missed periods are caught up in the next window, not at 07:05 during business hours, unless the owner marks the job as urgent |

## Example — Standard, Bun + pg-boss

```ts
import { createHash } from "node:crypto"

export function LocalMinutes(At: Date, Zone: string) {
  const Parts = new Intl.DateTimeFormat("en-GB", { timeZone: Zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(At)
  const Get = (T: string) => Number(Parts.find((P) => P.type === T)?.value ?? 0)
  return Get("hour") * 60 + Get("minute")
}

export function InWindow(At: Date, W: TBatchWindow) {
  const M = LocalMinutes(At, W.Zone)
  return W.StartMin <= W.EndMin ? M >= W.StartMin && M < W.EndMin : M >= W.StartMin || M < W.EndMin
}

export function TenantOffsetMinutes(TenantId: string, SpanMin: number) {
  return createHash("sha256").update(TenantId).digest().readUInt32BE(0) % Math.max(1, SpanMin)
}

export async function RunNightlyRecalc(TenantId: string, PeriodKey: string) {
  const W = await GetBatchWindow()
  let Cursor = await LoadCheckpoint(TenantId, "NightlyRecalc", PeriodKey)
  while (InWindow(new Date(), W)) {
    if (await AppUnderPressure()) { await Bun.sleep(5_000); continue }
    const Next = await RecalcChunk(TenantId, Cursor)
    if (Next === null) return MarkPeriodDone(TenantId, "NightlyRecalc", PeriodKey)
    Cursor = Next
    await SaveCheckpoint(TenantId, "NightlyRecalc", PeriodKey, Cursor)
  }
  Logger.info({ TenantId, PeriodKey, Job: "NightlyRecalc" }, "window closed, checkpoint saved")
}

export async function ScheduleNightlyForTenants(PeriodKey: string) {
  const W = await GetBatchWindow()
  const Span = Math.floor(((W.EndMin - W.StartMin + 1440) % 1440) / 2)
  for await (const Batch of TenantIdBatches(500)) {
    await db.insert(Outbox).values(Batch.map((TenantId) => ({
      TenantId,
      AggregateId: crypto.randomUUID(),
      Topic: "Job",
      DedupeKey: `NightlyRecalc:${PeriodKey}`,
      Payload: { Name: "NightlyRecalc", Data: { TenantId, PeriodKey }, StartAfterSeconds: TenantOffsetMinutes(TenantId, Span) * 60 },
    }))).onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
  }
}
```

`GetBatchWindow` reads `{ Zone, StartMin, EndMin }` from `SystemSettings` (the Ramadan row when its dates apply). `RecalcChunk` is the set-based chunk of `quality/performance/batch-job-throughput.md`; checkpoints are `backend/reliability/long-jobs-progress-resume.md`; The rows have the same shape `EnqueueMany` writes (`backend/reliability/background-jobs.md`), but one statement covers 500 tenants, each row with its own `TenantId`; the unique `(TenantId, DedupeKey)` makes a repeated schedule enqueue nothing new. The worker takes `TenantId` from the job data into every query; the scheduler itself runs once at window start under the queue's cron. Offsets use only the first half of the window, leaving the second half for the work.

Other stacks: Laravel `->between('2:00', '6:00')->timezone('Africa/Cairo')` on the scheduler plus the same chunk check; Sidekiq Enterprise periodic jobs with a window guard in the job.

## Verify

- [ ] `[M]` No app schedule between 23:00 and 01:00 `Africa/Cairo` (`grep` the cron definitions).
- [ ] `[M]` Calendar shows no heavy job within 30 minutes of the backup.
- [ ] `[S]` Test: `InWindow` true at 02:00 and 05:59, false at 06:00 and 01:59 Cairo, including the April and October DST dates.
- [ ] `[S]` A forced window close mid-run saves a checkpoint and the next run continues from it with no duplicated work.
- [ ] `[S]` Window usage per job is on the dashboard; none above 60% for the last week.
- [ ] `[A]` The nightly job reads only rows changed since its watermark (query plan uses the `UpdatedAt` index).

## Pitfalls

- **Every tenant at 00:00 local** → one spike, and skipped or doubled runs on DST nights → 02:00 plus a tenant offset.
- **Chaining jobs by clock ("report at 06:00 because close takes an hour")** → the report reads a half-closed day when close runs late → start on the completion record.
- **Killing a job at the window end** → half-written chunk, rework → stop between chunks with a checkpoint.
- **Manual "run now" with no limit** → daytime overload on demand → rate-limited low-priority queue.

## Related

`backend/workflows/scheduled-jobs.md` · `quality/performance/batch-job-throughput.md` · `backend/reliability/long-jobs-progress-resume.md` · `backend/reliability/job-priorities.md` · `backend/data/system-settings-table.md` · `devops/cron-systemd-timers.md` · `devops/backups-restore.md` · `backend/data/time-zones.md`
