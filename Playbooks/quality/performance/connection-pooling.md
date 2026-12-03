# Connection pooling

- **Situation:** "timeout acquiring a connection", requests hang under load then all fail, sizing the app pool, separate pools for web and jobs, PgBouncer in transaction mode, `prepared statement does not exist`, tenant context or `SET` that leaks between requests, external calls inside transactions.
- **Skip when:** the server side (max_connections budget, Postgres memory, installing PgBouncer) only: `devops/postgres-ops.md`. Managed serverless drivers that pool for you still follow the "no network inside a transaction" and "transaction-local state" rules.
- **Decision:** each process has one small pool per role (web 10–20, jobs ≤ 5) inside a written connection budget; a connection is held only while SQL runs, so no transaction waits on the network; session state is transaction-local (`set_config(…, true)`, `SET LOCAL`), so nothing leaks to the next request; a request that cannot get a connection fails fast with `503 OVERLOADED` and `Retry-After` (node-postgres after a 2 s acquire wait; postgres.js, which has no acquire timeout, through an in-flight cap in front of database routes, `quality/reliability/backpressure.md`). Pool sizes and codes are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every app that talks to Postgres |
| Standard | Production; background jobs next to the web process; RLS tenant context |
| Advanced | Many instances or autoscaling, PgBouncer or a provider pooler |

## Rules

### Minimum — always, never cut

- Pool size per process 10–20, not 100. Budget: `(web instances × 2 during deploys) × web pool + workers × job pool + 10 admin` stays under `max_connections`.
- No external HTTP call, email, file upload, PDF render or `sleep` inside `db.transaction`. Do the network work before (or after commit via the outbox, `architecture/events-side-effects.md`), then a short transaction.
- Every query inside a transaction callback is awaited; a floating promise loses its errors and may run after commit or not at all (`@typescript-eslint/no-floating-promises`).
- Tenant and user context is set with `set_config('app.tenant_id', $1, true)` inside the transaction; never session-level `SET`, which survives on the pooled connection into the next request.
- The connection string is never logged: on connect errors log host and database name only.

### Standard — adds

- Separate pools: web (`max: 15`), jobs (`max: 5`), reports on the replica client. A slow job batch cannot starve requests.
- Job concurrency per worker ≤ its pool size; pg-boss gets its own small pool (`max: 3`) counted in the budget.
- Acquisition wait capped: node-postgres `connectionTimeoutMillis: 2000`; postgres.js has no acquire timeout, so an in-flight limit in front of database routes (`quality/reliability/backpressure.md`) returns `503 OVERLOADED` with `Retry-After`, the same code and header as `quality/reliability/backpressure.md`.
- `statement_timeout` and `idle_in_transaction_session_timeout` on the app role (`devops/postgres-ops.md`).
- Pool metrics: active, idle and waiting; alert when waiting > 0 for 1 minute.
- `application_name` per process (`web`, `worker`) so `pg_stat_activity` shows who holds connections.

### Advanced — adds

- PgBouncer transaction mode: `prepare: false` in postgres.js (as `devops/postgres-ops.md`). PgBouncer 1.21+ can track protocol-level prepared statements when `max_prepared_statements` is above 0; keep `prepare: false` unless `SHOW CONFIG` on your PgBouncer confirms that setting and the concurrency suite passes with it; no session `SET`, session advisory locks, `LISTEN`, temp tables across transactions or `WITH HOLD` cursors.
- `LISTEN/NOTIFY` and pg-boss connect directly to Postgres (port 5432), not through PgBouncer.
- `max_lifetime` (e.g. 30 min) so connections rotate after failover and pick up role setting changes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 200 req/s, 3 queries of 5 ms each per request | Needed concurrency ≈ 200 × 0.015 s = 3 connections; a pool of 15 has headroom |
| Paymob or S3 call (p99 3 s) inside a transaction at 20 req/s | Needs ~60 connections → pool of 15 exhausted; after moving the call out, each request holds a connection ~10 ms |
| Pool exhausted, 500 requests arrive at once | postgres.js: requests past the in-flight cap get `503 OVERLOADED` with `Retry-After` at once, before touching the pool; node-postgres: requests still waiting after 2 s get the same `503`; the health route answers from memory, not from the pool |
| Deploy overlap: old and new instance both up | Budget counts both; `too many clients` never appears in a blue/green rehearsal |
| Tenant set with `SET app.tenant_id` (session level), pool `max: 1` | The next request on that connection reads the previous tenant's rows; fixed by `set_config(…, true)`; a test alternates two tenants on `max: 1` and each sees only its own |
| PgBouncer transaction mode with prepared statements on | `prepared statement "…" does not exist` on random requests; `prepare: false` |
| `pg_advisory_lock` (session) behind PgBouncer | Lock and unlock land on different server connections and the lock sticks; `pg_try_advisory_xact_lock` inside a transaction |
| Attacker floods a slow search endpoint to hold connections | In-flight limit per route and `statement_timeout` free the pool; other routes keep answering |
| Data at 100×: autoscaling to 50 instances × pool 15 = 750 > `max_connections` 100 | PgBouncer (`default_pool_size` 20) in front; app pools drop to 5 |
| Twice / parallel: 2 workers × concurrency 10 with job pool 5 | Jobs wait on the pool instead of failing; concurrency set to 5 per worker so waits stay at zero |
| Forgotten `await` on a query inside a transaction | The lint rule fails the build; at runtime the query's error is unhandled and its write may land after commit or be lost, so it is never relied on |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const WebClient = postgres(Env.DATABASE_URL, { max: 15, idle_timeout: 20, connect_timeout: 5, max_lifetime: 60 * 30, connection: { application_name: "web" } })
export const JobClient = postgres(Env.DATABASE_URL, { max: 5, idle_timeout: 20, connect_timeout: 5, connection: { application_name: "worker" } })
export const db = drizzle(WebClient, { schema })
export const JobDb = drizzle(JobClient, { schema })

export async function WithTenant<T>(TenantId: string, Work: (Tx: TTx) => Promise<T>) {
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT set_config('app.tenant_id', ${TenantId}, true)`)
    return Work(Tx)
  })
}

export async function AttachInvoicePdf(TenantId: string, InvoiceId: string) {
  const Invoice = await WithTenant(TenantId, (Tx) => Tx.query.Invoices.findFirst({
    columns: { Id: true, Number: true, TotalMinor: true },
    where: and(eq(Invoices.TenantId, TenantId), eq(Invoices.Id, InvoiceId)),
  }))
  if (!Invoice) throw new AppError("INVOICE_NOT_FOUND", 404)
  const Pdf = await RenderInvoicePdf(Invoice)
  const Key = `tenants/${TenantId}/invoices/${Invoice.Id}.pdf`
  await Storage.Put(Key, Pdf, { Signal: AbortSignal.timeout(15_000) })
  await WithTenant(TenantId, (Tx) =>
    Tx.update(Invoices).set({ PdfKey: Key }).where(and(eq(Invoices.TenantId, TenantId), eq(Invoices.Id, InvoiceId))))
}
```

The render and upload (seconds) happen with no connection held; each transaction lasts one statement, and both run with the RLS tenant context. A failed upload leaves the row unchanged; a failed update leaves an orphan object that the storage cleanup job removes.

Other stacks: node-postgres `new Pool({ max: 15, connectionTimeoutMillis: 2000 })`; Prisma `connection_limit` and `pool_timeout` in the URL, `pgbouncer=true` behind PgBouncer; Laravel `SET LOCAL` inside `DB::transaction`.

## Verify

- [ ] `[M]` `grep -rn "transaction(" src/` reviewed: no `fetch`, storage, mail or provider call inside a callback.
- [ ] `[M]` Test with pool `max: 1`: requests for tenant A and B alternate 100 times; each sees only its own rows.
- [ ] `[M]` Pool × instances × 2 + jobs + 10 < `max_connections`, written in the deploy docs.
- [ ] `[S]` k6 at 2× peak: `SELECT count(*), application_name, state FROM pg_stat_activity GROUP BY 2, 3` never shows `idle in transaction` above 1 and pool waiting stays 0.
- [ ] `[S]` With the pool saturated (load test), excess requests return `503 OVERLOADED` with `Retry-After` within 2 s, not 30 s timeouts.
- [ ] `[A]` Through PgBouncer, the concurrency test suite passes with `prepare: false`.

## Pitfalls

- **Raising the pool to 100 to fix waits** → Postgres thrashes, waits get longer → find the slow or network-bound transaction.
- **One pool for web and jobs** → an import of 50k rows starves checkout → separate pools.
- **`SET search_path` / `SET ROLE` per request** → leaks across pooled connections → `SET LOCAL` in a transaction.

## Related

`devops/postgres-ops.md` · `backend/data/multi-tenancy.md` · `quality/reliability/backpressure.md` · `backend/reliability/background-jobs.md` · `backend/reliability/outbound-calls.md` · `Stacks/Database.md` §7
