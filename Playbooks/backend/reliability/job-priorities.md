# Job priorities

- **Situation:** "the OTP SMS took 20 minutes because a campaign was sending", password-reset emails stuck behind a bulk import, payment webhooks waiting behind report generation, "make this job urgent", one queue for everything, a priority field that starves the low jobs forever.
- **Skip when:** a handful of job types that never compete (all finish in seconds and volumes are small). Fairness between tenants inside one class: `backend/reliability/tenant-fairness-noisy-neighbour.md`. Global overload: `quality/reliability/backpressure.md`.
- **Decision:** priority is capacity, not a number: jobs are split into three classes, each its own set of queues with its own reserved workers (`Critical` payments, webhooks and OTP; `Interactive` work a user is waiting for; `Bulk` campaigns, imports, re-indexing, reports), so bulk work can never occupy the workers that critical work needs; within a class, order is FIFO, and a job that is useless after a deadline carries `NotAfter` and completes as a no-op when stale. Class names, worker counts and deadlines are defaults when the project has none; the project's queue layout wins. Reserved capacity for critical work and idempotent handlers are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with both time-sensitive messages (OTP, reset) and bulk work |
| Standard | Production: classes with reserved workers, deadlines, per-class wait alerts |
| Advanced | Heavy bulk load: bulk workers in their own process or server, adaptive bulk concurrency |

## Rules

### Minimum — always, never cut

- Every queue name declares its class (`Critical.Sms.Otp`, `Interactive.Export.Small`, `Bulk.Campaign.Send`); a new job type picks its class in review.
- Critical and Interactive queues have their own workers (`Boss.work` registrations with their own `localConcurrency`) that never take Bulk jobs; Bulk workers never take Critical jobs. A busy Bulk class cannot delay a Critical job by more than one poll interval.
- No "priority" field on a single shared queue as the only mechanism: a steady stream of high jobs starves the low ones forever, and a burst of low ones already being worked still blocks.
- OTP, sign-in links and payment confirmations are Critical; a job is never moved up a class to "make it faster" without moving its peers.
- Jobs with a natural expiry carry `NotAfter` (an OTP SMS: 5 minutes, a "your order is ready" push: 2 hours); the handler compares it with the database clock and completes as `Expired` without sending.

### Standard — adds

- Worker budget per process (defaults): Critical 4, Interactive 4, Bulk 2, kept below the database pool together with web requests (`quality/performance/connection-pooling.md`).
- Per-class polling: Critical polls every 1 s, Bulk every 5–10 s, so idle bulk polling costs little.
- Alerts on oldest waiting job per class: Critical > 30 s, Interactive > 2 minutes, Bulk > 1 hour.
- Provider rate limits are split by class: the SMS provider's 50 messages/s gives Critical a reserved 10/s; Bulk uses the rest, never all.
- A job's class is fixed by its type, never by a field in the request: a client cannot mark its own export Critical.
- Inside the Bulk class, tenants share capacity through the fair dispatcher, not FIFO (`backend/reliability/tenant-fairness-noisy-neighbour.md`).

### Advanced — adds

- Bulk workers run as a separate systemd service (or server) with lower CPU weight (`CPUWeight=50`), so CPU-heavy bulk work cannot slow the web process.
- Bulk concurrency drops automatically when Critical or Interactive wait times pass half their alert threshold, and recovers when they fall.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A campaign enqueues 300,000 SMS while a user requests an OTP | The OTP goes to `Critical.Sms.Otp` with its own workers and the provider's reserved 10/s; delivered in seconds |
| All 4 Critical workers busy with a slow provider | Further Critical jobs wait for them, never for Bulk workers; the oldest-age alert fires at 30 s |
| OTP job retried after a 6-minute provider outage | `NotAfter` passed → completed as `Expired`, no SMS; the user asks for a new code |
| Bulk queue idle for hours | Bulk workers poll every 10 s; no CPU or database load from them |
| A request body containing `Priority: "Critical"` for an export | Ignored: the class comes from the job type; the field fails validation if the schema is strict (`400 VALIDATION_FAILED`) |
| Tenant A's export and tenant B's export both Interactive | Same class, same FIFO; per-tenant open-operation caps keep one tenant from filling it (`429 OPERATIONS_LIMIT`) |
| Clock on the worker 3 minutes slow | The handler compares `NotAfter` with the database's `now()`, so stale OTPs still expire on time |
| Data at 100×: 2M Bulk jobs pending, 200 Critical jobs/min | Critical fetches read only their own queue; Bulk depth does not slow them (4 workers / 1 s = 4 jobs/s ≥ 3.3 needed); Bulk drains at most `Workers / PollSeconds` per process (0.2 jobs/s with the defaults), so a backlog this size gets more Bulk workers or processes (or a shorter Bulk poll), sized from that formula |
| Twice / parallel: the same Critical job delivered to two workers | The queue's locking gives it to one; the handler is idempotent (`backend/reliability/background-jobs.md`) |

## Example — Standard, Bun + pg-boss

```ts
const Classes = {
  Critical: { Workers: 4, PollSeconds: 1 },
  Interactive: { Workers: 4, PollSeconds: 2 },
  Bulk: { Workers: 2, PollSeconds: 10 },
} as const

type TClass = keyof typeof Classes

export async function Register(Class: TClass, Name: string, Handler: (Data: TJobData) => Promise<void>) {
  const Queue = `${Class}.${Name}`
  await Boss.createQueue(Queue, { retryLimit: Class === "Bulk" ? 3 : 5, retryBackoff: true })
  await Boss.work<TJobData>(Queue, { batchSize: 1, localConcurrency: Classes[Class].Workers, pollingIntervalSeconds: Classes[Class].PollSeconds }, async ([Job]) => {
    if (Job.data.NotAfter && !(await StillDue(Job.data.NotAfter))) return Logger.info({ JobId: Job.id, Queue }, "job expired")
    await Handler(Job.data)
  })
}

const StillDue = async (NotAfter: string) => {
  const [Row] = await db.execute<{ Due: boolean }>(sql`SELECT now() < ${NotAfter}::timestamptz AS "Due"`)
  return Row.Due
}

await Register("Critical", "Sms.Otp", SendOtpSms)
await Register("Bulk", "Campaign.Send", SendCampaignMessage)
await Enqueue(Tx, TenantId, "Critical.Sms.Otp", { OtpId, NotAfter: ExpiresAt.toISOString() })
```

`localConcurrency` runs that many independent polling workers for the queue on each process, so with `batchSize: 1` the class runs at most that many jobs at once per process. Throughput is capped by the poll interval too: in pg-boss 12.40.1 a worker waits max(handler time, `pollingIntervalSeconds`) between fetches (measured: 7 workers, 0.3 s handler, 1 s poll = 7 jobs/s), so a class drains at most `Workers / PollSeconds` jobs per second per process; size both for the rate the class needs, and check your version for a fetch-again-when-busy option. `NotAfter` is checked against the database clock, not the worker's. `localConcurrency`, `batchSize`, `pollingIntervalSeconds` (minimum 0.5) and the queue options `retryLimit` / `retryBackoff` were checked against the pg-boss 12.40.1 type declarations; older majors named them differently, so check your version.

Other stacks: BullMQ separate queues with separate `Worker` concurrency (its `priority` option is ordering inside one queue, not reserved capacity); Laravel `queue:work --queue=critical` workers per class.

## Verify

- [ ] `[M]` With 100,000 Bulk jobs pending, an OTP job finishes in under 5 s (test).
- [ ] `[M]` Every queue name starts with a class; `grep` finds no unclassified `createQueue`.
- [ ] `[S]` An OTP job delayed past `NotAfter` sends nothing and is logged `expired`.
- [ ] `[S]` Stopping Critical workers for 1 minute raises the oldest-age alert.
- [ ] `[A]` A Bulk CPU spike leaves web p95 within its budget.

## Pitfalls

- **One queue with `priority` numbers** → low jobs starve under steady high load, and running bulk jobs still hold every worker → separate queues with reserved workers.
- **Raising a job's priority to fix one complaint** → everything becomes urgent, nothing is → class by type, reviewed.
- **Sending a stale OTP after retries** → users get codes that already expired, support tickets → `NotAfter`.

## Related

`backend/reliability/background-jobs.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md` · `quality/reliability/backpressure.md` · `backend/auth/otp.md` · `quality/observability/alerting.md`
