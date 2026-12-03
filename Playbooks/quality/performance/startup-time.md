# Startup time

- **Situation:** "the deploy waits two minutes for the new process", the app takes 40 s to start after a crash, a restart loop that never becomes ready, boot that runs migrations or warms every cache, a heavy library (Excel, PDF, browser, cloud SDK) imported at the top of every file, a missing environment variable found only at the first request, workers that run every overdue job at boot.
- **Skip when:** a CLI script or one-off job. The `/health` and `/ready` endpoints themselves: `quality/observability/health-checks.md`; the Bun binary and server options: `devops/bun-production.md`; the release switch: `devops/deploy-zero-downtime.md`.
- **Decision:** an API process listens within a second and is ready within 3 s (a written budget measured in CI): boot validates configuration and exits at once if it is wrong, creates the pools, pings the database and loads `SystemSettings` in one query, and nothing else; migrations are a deploy step, caches warm in the background after ready, heavy libraries load on first use (`await import`), and until ready the process answers `/health` but `/ready` and the API return `503`. Budgets and codes are defaults when the project has its own; no secrets in boot logs and no migrations inside app boot are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any server: config validated at boot, no migrations in boot, readiness after settings load |
| Standard | Production: boot phases logged with timings, 3 s ready budget in CI, lazy heavy imports, background warmup |
| Advanced | Several instances or frequent deploys: startup tracked per release, warmup bounded and prioritised, jobs started after ready with staggered schedules |

## Rules

### Minimum — always, never cut

- Configuration is parsed with a schema at the first line of boot; on failure the process logs the names of the bad variables (never their values) and exits `1`, so systemd's start limit alerts instead of a half-working server (`devops/process-manager-systemd.md`).
- Migrations never run inside app boot: two instances starting together would run them twice and every crash restart would re-check them; they are a deploy step (`backend/data/migrations.md`).
- Boot loads only what serving needs: pools, one `SELECT 1`, `SystemSettings` in one query (`backend/data/system-settings-table.md`). Per-tenant settings and caches load on first use.
- No network call at module import time (top-level `await fetch`, SDK clients that connect in their constructor); imports stay side-effect free.
- Until ready: `/health` 200, `/ready` 503, API routes `503 OVERLOADED` with `Retry-After: 1`, so a restarted process behind Nginx never serves without its settings.

### Standard — adds

- Each boot phase is logged with its duration (`config`, `listen`, `db`, `settings`, `ready`), and time to ready is measured in CI against a staging-sized database; a 20% regression fails the build.
- Heavy libraries used by a few routes (`exceljs`, PDF renderers, headless browsers, full cloud SDKs) are loaded with `await import()` inside the handler or job that needs them.
- Cache warmup runs after ready, in the background, with a concurrency limit, hottest keys first (`quality/performance/cache-stampede.md`).
- A dependency down at boot: the process stays up and not ready, retries every 2 s, and exits `1` after 60 s so systemd restarts it with backoff; the deploy aborts and the old release keeps serving.
- The server runs the CI-built output, not TypeScript sources (`devops/bun-production.md`).

### Advanced — adds

- Workers start consuming only after ready, and catch up overdue schedules through the queue's own scheduler, never by running everything missed at once (`backend/workflows/scheduled-jobs.md`).
- One-time boot tasks that must run once per cluster (seeding a missing setting row) take an advisory lock or run in the deploy step (`backend/reliability/single-runner-leader.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `DATABASE_URL` missing or malformed | Exit `1` within 100 ms with `invalid configuration: DATABASE_URL`; no value printed; systemd start limit fires the alert |
| Database unreachable at boot | `/health` 200, `/ready` 503; retries every 2 s; after 60 s exit `1`; the deploy aborts and traffic stays on the old release |
| Restarted process receives requests before settings load | API answers `503 OVERLOADED` with `Retry-After: 1`; the client retries; Nginx tries another upstream only if `proxy_next_upstream` includes `http_503` and the request is idempotent |
| `exceljs` imported at the top of the app adds 1.5 s to every start | Moved to `await import("exceljs")` in the export job; boot time back under budget |
| Warmup of 50,000 cache keys at boot | Runs after ready with a limit of 5 at a time; the process serves at once and fills the rest on demand |
| Two instances start together during blue/green | Neither runs migrations or one-time writes; both only read; nothing collides |
| Attacker: probes `/ready` during a restart to learn internals | Public `/ready` returns only the status; dependency names and errors go to the logs and the internal port (`quality/observability/health-checks.md`) |
| Boot logs print the parsed configuration for debugging | Not allowed: only variable names and phase timings are logged; secrets never reach the journal |
| Data at 100×: 10,000 tenants with their own settings | Not loaded at boot; read per tenant on first use into a bounded LRU; boot time unchanged |
| Twice / parallel: a crash loop restarts the process 5 times in a minute | systemd's `StartLimitBurst` stops it and alerts; each attempt exited fast on the same cause, so nothing half-started served traffic |

## Example — Standard, Bun + Hono

```ts
const Boot = performance.now()
const Took = (Phase: string, Since: number) => Logger.info({ Phase, Ms: Math.round(performance.now() - Since) }, "boot phase")

const Parsed = EnvSchema.safeParse(process.env)
if (!Parsed.success) {
  Logger.fatal({ Invalid: Parsed.error.issues.map((I) => I.path.join(".")) }, "invalid configuration")
  process.exit(1)
}
export const Env = Parsed.data

let Ready = false
App.get("/health", (c) => c.json({ Status: "ok" }))
App.get("/ready", (c) => (Ready ? c.json({ Status: "ready" }) : c.json({ Status: "starting" }, 503)))
App.use("/api/*", async (c, next) => {
  if (Ready) return next()
  c.header("Retry-After", "1")
  return c.json(ErrorBody("OVERLOADED"), 503)
})

export const Server = Bun.serve({ hostname: "127.0.0.1", port: Env.PORT, fetch: App.fetch, idleTimeout: 60 })
Took("listen", Boot)

async function Init(): Promise<void> {
  try {
    const Started = performance.now()
    await db.execute(sql`SELECT 1`)
    await StartSettings()
    Took("init", Started)
    Ready = true
    Took("ready", Boot)
    void WarmHotCaches(5).catch((Err) => Logger.warn({ Code: PgCode(Err) }, "cache warmup failed"))
  } catch (Err) {
    if (performance.now() - Boot > 60_000) {
      Logger.fatal({ Code: PgCode(Err) }, "dependencies unavailable at boot")
      process.exit(1)
    }
    await Bun.sleep(2_000)
    return Init()
  }
}
void Init()

export async function BuildOrdersWorkbook(Rows: TOrderExportRow[]) {
  const { default: ExcelJS } = await import("exceljs")
  const Book = new ExcelJS.Workbook()
  Book.addWorksheet("Orders").addRows(Rows.map(OrderCells))
  return Book.xlsx.writeBuffer()
}
```

`EnvSchema` is the project's zod schema for environment variables; `StartSettings` loads the `SystemSettings` snapshot in one query and subscribes to changes (`backend/data/system-settings-table.md`). `ErrorBody` builds the standard error shape (`backend/api/error-format.md`). `WarmHotCaches(5)` fills the top keys with at most 5 builds at once. Errors are logged as `PgCode(Err)` (the shared helper of `backend/data/advisory-locks.md`), never the raw object: a Drizzle query error's message holds the SQL and its bound values, and driver errors can carry connection details. The 60 s limit is a deadline, not a retry count, so a connect attempt that hangs cannot stretch it; keep the driver's `connect_timeout` (postgres.js) at a few seconds. The shutdown sequence sets `Ready = false` first (`quality/reliability/graceful-shutdown.md`).

Other stacks: Node the same, plus `node --env-file` for config; NestJS `app.listen` after `onModuleInit` must not run migrations; Laravel `php artisan config:cache` and `route:cache` at deploy, never at request time.

## Verify

- [ ] `[M]` Starting with an empty `DATABASE_URL` exits 1 and the log shows the name, not a value.
- [ ] `[M]` `grep -rn "migrate(" src/` finds no call from the server entry.
- [ ] `[S]` CI measures time to `/ready` 200 on a staging-sized database; under 3 s.
- [ ] `[S]` With the database stopped, `/health` is 200, `/ready` 503 and an API call returns 503 with `Retry-After`.
- [ ] `[A]` Startup time per release is in the release notes; a regression over 20% is explained before merge.

## Pitfalls

- **`await migrate()` in `main.ts`** → parallel migrations at deploy and slow crash recovery → deploy step.
- **Warming every cache before listening** → minutes of unavailability after each crash → warm after ready.
- **Top-level import of rarely used heavy libraries** → every boot pays for them → `await import()` where used.
- **Readiness that ignores settings** → a process serves with defaults instead of the owner's values → ready only after `StartSettings`.

## Related

`quality/observability/health-checks.md` · `devops/bun-production.md` · `devops/deploy-zero-downtime.md` · `devops/process-manager-systemd.md` · `quality/reliability/graceful-shutdown.md` · `backend/data/system-settings-table.md` · `quality/performance/cache-stampede.md`
