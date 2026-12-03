# Bulkheads

- **Situation:** one slow payment gateway made the whole site hang, a heavy report took every database connection and checkout stopped, a webhook storm blocked the admin panel, PDF generation starved the email jobs, "isolate this so it can't take everything down", sizing concurrency limits per provider.
- **Skip when:** an internal tool with a handful of users and one dependency. Per-tenant fairness in shared queues and APIs: `backend/reliability/tenant-fairness-noisy-neighbour.md`. Global overload and load shedding: `quality/reliability/backpressure.md`.
- **Decision:** shared capacity is split into compartments that cannot borrow from each other: one database pool per role (web, jobs, reports), one concurrency limit per outbound dependency, one in-flight cap per route class (public API, webhooks, admin, exports) and one queue per kind of heavy work; each compartment has a fixed limit, a short bounded wait and then fails fast with `503 OVERLOADED` and `Retry-After`, so a slow part fills only its own compartment. Limits and names are defaults when the project has its own; every limit lying inside the database connection budget, permits released on every path and a timeout on the work inside a compartment are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production app: web and jobs do not share one unbounded pool; every outbound call has a timeout |
| Standard | Several providers or heavy reports: separate pools per role, a concurrency limit per provider, separate queues for heavy work |
| Advanced | High traffic or SLA: route-class caps, separate worker processes, limits shared across instances, rejection metrics and alerts |

## Rules

### Minimum — always, never cut

- Background jobs and web requests use separate pools (or the jobs pool is capped below the web one): a job burst never waits users out of connections (`quality/performance/connection-pooling.md`).
- Work inside a compartment has its own timeout (`quality/reliability/timeouts-retries.md`); a permit held by a call with no timeout is a permit lost.
- Permits are released in `finally`; a thrown error, a timeout and a cancelled request all release.

### Standard — adds

- Database roles and pools: web 10–20, jobs ≤ 5, reports 2–3 with its own role and a longer `statement_timeout`, on the replica when one exists; pool size × processes × 2 during deploys stays under `max_connections` minus 10.
- One `Bulkhead` per outbound dependency (each payment gateway, SMS, email, maps, LLM): `Limit` = the call rate needed × normal latency (Little's law) with headroom, never above the provider's concurrency or rate allowance divided by the number of instances.
- Waiting is short and bounded: at most `MaxWaiting` callers wait up to `WaitMs` (default 1 s for requests); beyond that `503 OVERLOADED` with `Retry-After` at once.
- Heavy kinds of work (PDF, image processing, imports, report exports) get their own queues and worker concurrency; CPU-heavy ones run in a separate worker process (`backend/reliability/background-jobs.md`).
- Health and readiness endpoints sit outside every bulkhead; payment and provider webhooks have their own compartment (`quality/reliability/backpressure.md`).
- `bulkhead_in_use{bulkhead}` and `bulkhead_rejected_total{bulkhead}` metrics; alert when a compartment rejects more than 1% of calls for 5 minutes.

### Advanced — adds

- Route-class caps as middleware: public API, admin, webhooks, exports each with their own in-flight limit per instance.
- When instances scale often, provider limits are shared across instances (a token bucket in Redis, or a Postgres counter row with a conditional update) instead of a per-instance division.
- Limits live in `SystemSettings` (`Bulkhead.<Name>.Limit`) so they can be tuned during an incident without a deploy.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Paymob latency jumps from 400 ms to 8 s | Paymob's 10 permits fill, 20 callers wait up to 1 s, the rest get `503 OVERLOADED` in milliseconds; SMS, catalogue and admin keep their own capacity and stay fast |
| A month-end report runs 40 s queries | It uses the reports pool of 3 on its own role; checkout's web pool is untouched |
| Webhook storm: 5,000 callbacks/min after a provider outage | The webhook compartment fills; excess gets `503` and the provider retries later; the record-and-enqueue handler keeps each permit for milliseconds |
| Work throws or times out 1,000 times in a row | Every permit returns in `finally`; `bulkhead_in_use` back to 0 after the burst (test) |
| Attacker loops the export endpoint from many accounts | The exports compartment (4 per instance) and the per-user job limit cap the damage; other route classes are unaffected; excess gets `503`/`429` before any work runs |
| Limits sized too small for normal Friday-evening traffic | `bulkhead_rejected_total` above 1% for 5 minutes alerts; the limit is raised in `SystemSettings` within the connection and provider budget |
| Data at 100×: scale from 2 to 20 instances, provider allows 50 concurrent calls | A per-instance limit of 10 would send 200; the limit becomes 50 ÷ 20 = 2 per instance, or a shared token bucket, recalculated when instance count changes |
| Data at 100×: 100,000 PDFs queued for an annual statement run | The PDF queue and worker process absorb it at their own concurrency; email and OTP queues keep their age targets (`quality/observability/queue-monitoring.md`) |
| Twice / parallel: two calls release a permit at the same instant | JavaScript runs them one after the other; each release either hands the permit to the next waiter or decrements once, so the count never drifts |
| Tenant A's 200,000-row import fills the import queue | Import is its own compartment; per-tenant dispatch (`backend/reliability/tenant-fairness-noisy-neighbour.md`) keeps tenant B's import moving within it |

## Example — Standard, TypeScript

```ts
export class Bulkhead {
  private Active = 0
  private readonly Waiting: { Resolve: () => void; Timer: ReturnType<typeof setTimeout> }[] = []

  constructor(private readonly Name: string, private readonly Limit: () => number, private readonly MaxWaiting: number, private readonly WaitMs: number) {}

  async Run<T>(Work: () => Promise<T>): Promise<T> {
    await this.Acquire()
    BulkheadInUse.set({ bulkhead: this.Name }, this.Active)
    try {
      return await Work()
    } finally {
      this.Release()
      BulkheadInUse.set({ bulkhead: this.Name }, this.Active)
    }
  }

  private Acquire(): Promise<void> {
    if (this.Active < this.Limit()) {
      this.Active++
      return Promise.resolve()
    }
    if (this.Waiting.length >= this.MaxWaiting) return Promise.reject(this.Rejected())
    return new Promise((Resolve, Reject) => {
      const Entry = {
        Resolve: () => { clearTimeout(Entry.Timer); Resolve() },
        Timer: setTimeout(() => {
          this.Waiting.splice(this.Waiting.indexOf(Entry), 1)
          Reject(this.Rejected())
        }, this.WaitMs),
      }
      this.Waiting.push(Entry)
    })
  }

  private Release() {
    this.Active--
    while (this.Waiting.length > 0 && this.Active < this.Limit()) {
      this.Active++
      this.Waiting.shift()?.Resolve()
    }
  }

  private Rejected() {
    BulkheadRejected.inc({ bulkhead: this.Name })
    return new AppError("OVERLOADED", 503)
  }
}

export const PaymobBulkhead = new Bulkhead("Paymob", () => GetSetting("Bulkhead.Paymob.Limit"), 20, 1_000)

export const CreatePaymobIntent = (Body: TPaymobIntent) =>
  PaymobBulkhead.Run(() => OutboundFetch(PaymobUrl("/v1/intention/"), { Provider: "Paymob", method: "POST", body: JSON.stringify(Body), headers: PaymobHeaders(), TimeoutMs: 5_000 }))
```

A released permit passes straight to the next waiter, so `Active` stays at the limit while anyone waits; a limit lowered in `SystemSettings` takes effect as permits return, a raised one wakes waiters on the next release. The error middleware adds `Retry-After` to every `503` (`backend/api/error-format.md`). `OutboundFetch` brings the timeout and retry policy (`quality/reliability/timeouts-retries.md`); retries of idempotent calls run inside the same permit, so a retry storm cannot widen the compartment. This create call is not marked idempotent, so it is never retried. `PaymobUrl` and `PaymobHeaders` stand for the adapter's own base URL and auth header from `SystemSettings` (`backend/reliability/outbound-calls.md`). A route-class cap is the same class used from a Hono middleware around `Next()`.

Other stacks: `p-limit` gives the permit part without the bounded wait; resilience4j `Bulkhead` (Java), Polly `BulkheadPolicy` / rate limiter (.NET); Nginx `limit_conn` per location gives a coarse route-class cap.

## Verify

- [ ] `[M]` Jobs and web requests use different pools (or the jobs pool is smaller); `SELECT application_name, count(*) FROM pg_stat_activity GROUP BY 1` shows both under their sizes.
- [ ] `[S]` A provider stub sleeping 10 s: calls to that provider get `503 OVERLOADED` within ~1 s once full, while another provider's calls stay under their normal p95.
- [ ] `[S]` 1,000 failing calls through a bulkhead leave `bulkhead_in_use` at 0.
- [ ] `[S]` Sum of all pool sizes × instances × 2 is below `max_connections` minus 10 (written in the runbook).
- [ ] `[A]` With 20 instances the provider never sees more concurrent calls than its allowance (load test against a stub that counts).

## Pitfalls

- **One shared pool for web, jobs and reports** → a report blocks checkout → a pool per role.
- **Bulkhead without a timeout inside** → permits held forever by hung calls → timeouts on the work.
- **Unbounded waiting queue** → the bulkhead becomes a memory leak and a 30 s spinner → bounded wait, then fail fast.
- **Per-instance limits after scaling out** → the provider sees N× the allowed load and bans the key → divide or share the limit.

## Related

`quality/reliability/backpressure.md` · `quality/reliability/timeouts-retries.md` · `quality/performance/connection-pooling.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md` · `backend/reliability/background-jobs.md` · `quality/reliability/degraded-mode-fallbacks.md`
