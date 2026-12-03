# Queue throughput

- **Situation:** "the queue has 80,000 jobs waiting", jobs drain slower than they arrive, "add more workers" did not help, the provider returns `429` once workers are raised, the pg-boss job table grew to millions of rows and fetches got slow, enqueuing 100,000 jobs takes minutes, choosing `batchSize` and `localConcurrency`, "is Postgres enough for our queue or do we need Redis".
- **Skip when:** the queue design (idempotent handlers, retries, outbox enqueue, dead jobs): `backend/reliability/background-jobs.md`. Critical jobs stuck behind bulk ones: `backend/reliability/job-priorities.md`. One tenant's flood: `backend/reliability/tenant-fairness-noisy-neighbour.md`. Rows that are themselves the work: `backend/data/queue-tables-skip-locked.md`.
- **Decision:** a queue's throughput is sized, not guessed: the target rate is capped by the tightest limit the handler hits (database pool, provider rate, CPU); a pg-boss worker fetches its next batch only after max(handler seconds, `pollingIntervalSeconds`), so `localConcurrency` per process = target per process × that time ÷ `batchSize`, and jobs in flight (rate × handler seconds, Little's law) stay below the pool; producers enqueue in bulk (`insert` in chunks of 1,000); jobs that do the same bulk operation are fetched together (`batchSize`) and handled with one statement or one provider bulk call; high-volume queues are `partition: true` with completed jobs deleted after one day; the oldest ready job's age per queue is alerted against that queue's target (`quality/observability/queue-monitoring.md`). Numbers are defaults when the project has its own; idempotent handlers and the tenant check on every job are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few hundred jobs a day: bulk enqueue, concurrency below the pool, payloads of ids |
| Standard | Thousands to millions a day: in-flight sizing per queue, batch handlers, retention, backlog alerts |
| Advanced | Sustained hundreds of jobs per second: partitioned queues, dedicated worker processes per class, measured queue load on the database, a Redis queue only when that load is the bottleneck |

## Rules

### Minimum — always, never cut

- Enqueue many jobs with `Boss.insert(Name, Jobs)` in chunks of 1,000 (or `EnqueueMany` inside a transaction, `backend/reliability/background-jobs.md`), never `send` in a loop.
- In-flight handlers that touch the database never exceed that worker process's pool size; pg-boss's own pool (`max`) is counted in the connection budget (`quality/performance/connection-pooling.md`).
- Payloads carry ids and the `TenantId` (a few hundred bytes); the handler loads rows by `(TenantId, Id)`.
- A batch handler (`batchSize` above 1) fails and retries the whole batch when it throws, so each job in it must be safe to run twice (skip work already done).

### Standard — adds

- Size each queue: target = min(needed jobs/s, 90% of the provider's rate); `localConcurrency = floor(TargetPerProcess × max(HandlerSeconds, PollingIntervalSeconds) ÷ batchSize)` (at least 1); in flight per process = `TargetPerProcess × HandlerSeconds` ≤ its pool. A worker waits for its next poll even when the queue is full: measured on pg-boss 12.40.1, 7 workers with `batchSize` 1, a 0.3 s handler and a 1 s poll drained 7 jobs/s, not 23. Raising workers past the provider's rate only buys `429`s and retries.
- `batchSize` above 1 only when the handler turns the batch into one operation (one `UPDATE … WHERE "Id" IN`, one provider bulk call), with `burstWhenBatchFull: true` so the worker keeps fetching while batches come back full (measured: `batchSize` 5, 7 workers, 109 jobs/s); independent slow calls use `batchSize: 1` with more `localConcurrency`.
- `pollingIntervalSeconds` 0.5 (the minimum) to 2 for interactive queues; slower for bulk ones. Many idle queues × workers × processes each poll the database: count it before adding workers to quiet queues.
- High-volume queues: `createQueue(Name, { partition: true, deleteAfterSeconds: 86_400 })`, so completed jobs leave a dedicated table after a day instead of the default week (`quality/performance/vacuum-bloat.md`).
- Per queue: the numbers and age-against-target alerts of `quality/observability/queue-monitoring.md` (OTP 60 s, emails 5 min, bulk campaigns 2 h). `Boss.getQueue(Name)` counts come from pg-boss's stats cache (refreshed about every 60 s; 0 right after an insert in a test): a dashboard number, not an alert input.

### Advanced — adds

- Separate worker processes per class (`backend/reliability/job-priorities.md`), each with its own pool; bulk classes scale out without taking interactive capacity.
- Queue statements are a line in `pg_stat_statements`; move a queue to BullMQ on a durable Redis (`devops/redis-ops.md`) only when that load is the measured database bottleneck, keeping the outbox in front.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 100,000 SMS for a campaign enqueued with `send` in a loop | Replaced by 100 `insert` calls of 1,000 jobs, run in a job after the campaign row commits |
| SMS handler takes 0.3 s, provider allows 50/s, 2 worker processes | Target 45/s, 22.5 per process; a worker takes at most one job per 0.5 s poll, so `localConcurrency` 11 per process gives 44 SMS/s with about 7 in flight per process; no `429`; 100,000 SMS take about 38 minutes, shown as the campaign ETA |
| Batch of 200 reindex jobs, the handler throws on one bad product | The batch retries; the bulk statement skips rows already indexed at the current version; the bad id is logged and completed as a no-op on the next attempt |
| Job table holds 20M completed rows, fetches take 300 ms | `deleteAfterSeconds` cut to one day and the queue moved to `partition: true`; fetch time back under 10 ms |
| `localConcurrency` 50 with a pool of 10 | Handlers wait for connections, time out and retry, throughput drops; sized back to the pool |
| Attacker or bug: one tenant enqueues 500,000 jobs | Fed through the per-tenant dispatcher (`backend/reliability/tenant-fairness-noisy-neighbour.md`); other tenants' jobs keep their share |
| A job payload carries another tenant's `OrderId` | Loaded by `(TenantId, Id)`, nothing found, completed as a no-op with a warning; nothing of the other tenant is touched |
| Deploy restarts workers with 300 jobs active | Workers stop fetching and finish in-flight jobs within the shutdown deadline (`quality/reliability/graceful-shutdown.md`); the rest expire and retry idempotently |
| Data at 100×: 2,000 jobs/s of the same kind | `batchSize` 100 with `burstWhenBatchFull` makes about 20 fetches and 20 completions per second instead of 4,000 statements; a partitioned queue; database CPU from queue statements measured |
| Twice / parallel: two worker processes poll the same queue | Each fetch uses `SKIP LOCKED`, so they get different jobs; a job expired while running can run again, which the idempotent handler absorbs |

## Example — Standard, Bun + pg-boss 12

```ts
const WorkerProcesses = Number(Env.WORKER_PROCESSES ?? 2)
const SmsPerProcess = (0.9 * 50) / WorkerProcesses
const SmsWorkers = Math.max(1, Math.floor(SmsPerProcess * Math.max(0.3, 0.5)))

export async function StartQueues() {
  await Boss.createQueue("Sms.Send", { partition: true, deleteAfterSeconds: 86_400, retryLimit: 5, retryBackoff: true, retryDelay: 30 })
  await Boss.createQueue("Search.Reindex", { partition: true, deleteAfterSeconds: 86_400 })
  await Boss.work("Sms.Send", { batchSize: 1, localConcurrency: SmsWorkers, pollingIntervalSeconds: 0.5 },
    async ([Job]) => SendCampaignSms(Job.data.TenantId, Job.data.MessageId))
  await Boss.work("Search.Reindex", { batchSize: 200, burstWhenBatchFull: true, pollingIntervalSeconds: 2 }, async (Jobs) => {
    const ByTenant = new Map<string, string[]>()
    for (const J of Jobs) ByTenant.set(J.data.TenantId, [...(ByTenant.get(J.data.TenantId) ?? []), J.data.ProductId])
    for (const [TenantId, Ids] of ByTenant) {
      // eslint-disable-next-line no-await-in-loop -- one bulk statement per tenant in the batch
      await ReindexProducts(TenantId, Ids)
    }
  })
}

export async function EnqueueCampaignMessages(TenantId: string, MessageIds: string[]) {
  for (let I = 0; I < MessageIds.length; I += 1_000) {
    // eslint-disable-next-line no-await-in-loop -- one insert statement per 1,000 jobs
    await Boss.insert("Sms.Send", MessageIds.slice(I, I + 1_000).map((MessageId) => ({ data: { TenantId, MessageId } })))
  }
}

```

`Boss` is the instance of `backend/reliability/background-jobs.md`, created in the worker process with `max: 5`; the app pool of each worker process is 10, above its 7 SMS in flight. `SendCampaignSms` loads the `CampaignMessages` row by `(TenantId, Id)`, skips it when `SentAt` is set, and sends with the provider idempotency key `sms:<MessageId>`; the message rows were inserted in the campaign's transaction, which is what makes the jobs safe to repeat. `ReindexProducts` is one set-based statement filtered by tenant. Option names were checked against the pg-boss 12.40.1 type definitions and run on PostgreSQL 16; `burstWhenBatchFull` and the stats fields may be missing in older 12.x minors, so check your version.

Other stacks: BullMQ `Worker` `concurrency` and `addBulk`, with `limiter` for provider rates; graphile-worker `concurrency` and `addJobs` in SQL.

## Verify

- [ ] `[M]` `grep -rn "Boss.send" src/` finds no call inside a loop over a list.
- [ ] `[M]` For each queue: `localConcurrency × WorkerProcesses` ≤ the pool size of those processes.
- [ ] `[S]` Load test: 10,000 jobs drain at the computed rate with zero provider `429` and zero pool timeouts.
- [ ] `[S]` A dashboard shows ready depth, oldest ready age, oldest active age and failed per queue; the age alert fires in staging (`quality/observability/queue-monitoring.md`).
- [ ] `[A]` `pg_stat_statements` share of queue statements is recorded at peak and below the agreed budget.

## Pitfalls

- **More workers to fix a slow provider** → `429`s, retries, a longer backlog → size by the provider's rate.
- **`batchSize` 100 with a `Promise.all` of 100 provider calls** → unbounded fan-out and whole-batch retries → `batchSize: 1` and `localConcurrency`.
- **Workers sized by Little's law alone** → each worker idles until its next poll, so throughput tops out at workers ÷ poll seconds → poll-aware sizing or `burstWhenBatchFull`.
- **Default one-week retention on a million-jobs-a-day queue** → millions of dead rows in the fetch path → one day, partitioned.

## Related

`backend/reliability/background-jobs.md` · `backend/reliability/job-priorities.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md` · `quality/reliability/backpressure.md` · `quality/performance/connection-pooling.md` · `quality/performance/batch-job-throughput.md` · `quality/observability/queue-monitoring.md`
