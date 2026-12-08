# Quality playbooks — the "-ilities"

Start with `BASELINE.md` on every code task, and scan `TRAPS.md` (mechanical checks for the common traps) before calling it done. Open a file below only when the task touches its area. `planned` = not written yet.

Design-time questions for each quality stay in `Quality-Gate.md`; these files are the implementation at each level.

## Maintainability

| Situation | File | Status |
|---|---|---|
| SOLID, interfaces, "should this be abstract?", dependency injection | `maintainability/solid-pragmatic.md` | ✅ |
| New module, who may import what, shared code | `maintainability/module-boundaries.md` | ✅ |
| Naming, folder layout, where a file goes | `maintainability/naming-structure.md` | ✅ |
| Long functions, deep nesting, big files, god services | `maintainability/complexity-limits.md` | ✅ |
| Changing old code safely, cleaning up while fixing | `maintainability/refactoring.md` | ✅ |
| Shortcuts, TODOs, "we'll fix it later" | `maintainability/tech-debt.md` | ✅ |
| Is this still used? Finding and deleting unused code, routes, settings and columns safely | `maintainability/dead-code.md` | ✅ |
| Writing error messages developers and on-call can act on: constant text, cause chains, config errors, no data leaks | `maintainability/error-messages.md` | ✅ |
| Removing old feature flags: code first then the row, tenant overrides, mobile and open tabs still reading the flag | `maintainability/flag-cleanup.md` | ✅ |
| Changing old code with no tests: pin what it does today with snapshot tests before touching it | `maintainability/legacy-characterisation.md` | ✅ |
| Tsconfig strictness, no any, ts-ignore, casts on request data, lint rules for types, making an old codebase strict | `maintainability/typescript-strictness.md` | ✅ |

## Observability

| Situation | File | Status |
|---|---|---|
| Logs, log levels, what to log and never log | `observability/logging.md` | ✅ |
| Request id, following one request through logs and jobs | `observability/request-correlation.md` | ✅ |
| Sentry, crash reports, unhandled errors | `observability/error-tracking.md` | ✅ |
| Metrics, dashboards, RED / USE, Prometheus | `observability/metrics.md` | ✅ |
| Health, readiness, liveness, uptime checks | `observability/health-checks.md` | ✅ |
| Alerts, on-call, SLOs, "tell me when it breaks" | `observability/alerting.md` | ✅ |
| Distributed tracing, OpenTelemetry | `observability/tracing.md` | ✅ |
| The server is green but nobody can pay: payment success ratio, webhooks not arriving, stuck orders, OTP delivery | `observability/business-metrics-monitoring.md` | ✅ |
| How long to keep logs, the log service bill growing, ingest limits, a bug loop that flooded the logs | `observability/log-retention-cost.md` | ✅ |
| An operations dashboard in Grafana: what goes on it, deploy markers, dashboards in the repo, not hammering the database | `observability/ops-dashboards.md` | ✅ |
| What to watch and alert on in PostgreSQL: connections, long transactions, locks, wraparound, replica lag, WAL archiving | `observability/postgres-monitoring.md` | ✅ |
| Jobs or emails arriving late, a dead worker nobody noticed, a cron that stopped, outbox rows piling up | `observability/queue-monitoring.md` | ✅ |
| SLOs, error budgets and burn-rate alerts; what uptime we can promise the client and how to measure it | `observability/slo-error-budgets.md` | ✅ |
| Checking real user journeys (login, list, detail) from outside every few minutes with a synthetic tenant | `observability/synthetic-uptime-checks.md` | ✅ |

## Reliability

| Situation | File | Status |
|---|---|---|
| try/catch, error classes, error middleware, unhandled rejections | `reliability/error-handling.md` | ✅ |
| Shutdown, restarts, deploys dropping requests | `reliability/graceful-shutdown.md` | ✅ |
| Timeouts, retries, backoff, circuit breaker | `reliability/timeouts-retries.md` | ✅ |
| Overload, queues growing, load shedding | `reliability/backpressure.md` | ✅ |
| One slow provider or heavy report must not take everything down: pools per role, limits per provider and route class | `reliability/bulkheads.md` | ✅ |
| Nightly checks for rules that span tables: paid orders without payment, stock vs movements, child rows of another tenant | `reliability/data-integrity-reconcilers.md` | ✅ |
| What still works when a part fails: cached values with their time, hidden sections, fail closed for money and auth | `reliability/degraded-mode-fallbacks.md` | ✅ |
| A provider is down (payment, SMS, storage, Cloudflare): what we do during it and how we catch up and reconcile after | `reliability/dependency-outage.md` | ✅ |
| Testing that retries, breakers, fallbacks and alerts really work: monthly failure drills on staging | `reliability/failure-drills.md` | ✅ |

## Availability

| Situation | File | Status |
|---|---|---|
| Deploy without downtime, reload, blue-green | `../devops/deploy-zero-downtime.md` | ✅ |
| Failover, second server, database replica promotion | `../devops/disaster-recovery-drill.md` | ✅ |

## Scalability

| Situation | File | Status |
|---|---|---|
| Stateless processes, sessions and files outside the process | `scalability/stateless.md` | planned |
| More than one instance, load balancing, cluster mode | `scalability/horizontal-scaling.md` | planned |
| Read-heavy load, replicas | `scalability/read-replicas.md` | planned |
| Huge tables, partitioning, archiving | `scalability/partitioning.md` | planned |

## Performance

| Situation | File | Status |
|---|---|---|
| Slow queries, N+1, EXPLAIN, indexes, related rows | `performance/query-performance.md` | ✅ |
| Many items: batching, bulk insert, settings snapshot, `Promise.all`, concurrency limits | `performance/round-trips.md` | ✅ |
| Exports, uploads, caches, memory growth, OOM | `performance/memory.md` | ✅ |
| Heavy computation, nested loops, regex, sync APIs, event-loop lag | `performance/event-loop-cpu.md` | ✅ |
| "It's slow", performance targets | `performance/performance-budget.md` | planned |
| Finding the slow part, profiling | `performance/slow-query-triage.md` | ✅ |
| Adding or choosing indexes: composite order, partial, covering, unused indexes | `performance/indexing-strategy.md` | ✅ |
| N+1 hidden in Drizzle `with`, serializers, permission checks per row | `performance/n-plus-one-orm.md` | ✅ |
| Pool size, "timeout acquiring connection", PgBouncer pitfalls, tenant context leaks | `performance/connection-pooling.md` | ✅ |
| Polling clients, ETag, 304, `Vary` | `performance/http-caching-etag.md` | ✅ |
| CDN, static asset headers, old chunks after deploy, fonts | `performance/cdn-static-assets.md` | ✅ |
| Big JSON responses, gzip/brotli, list DTOs | `performance/payload-size-compression.md` | ✅ |
| Counters, likes, invoice numbering, lock waits on one row | `performance/hot-rows-contention.md` | ✅ |
| Materialized views: refresh, staleness, tenant safety | `performance/materialized-views.md` | ✅ |
| "The database is slow": pg_stat_statements → EXPLAIN → fix | `performance/slow-query-triage.md` | ✅ |
| Cache expiry spikes, cold start, stale-while-revalidate | `performance/cache-stampede.md` | ✅ |
| JS bundle too big, `"use client"`, lazy heavy libraries | `performance/frontend-bundle-size.md` | ✅ |
| Heavy images, next/image, WebP variants, CLS | `performance/image-optimization.md` | ✅ |
| jsonb columns: filters, GIN, promoting keys | `performance/json-columns-performance.md` | ✅ |
| Slow date or day filters and reports, seq scans, range caps | `performance/full-table-scans.md` | ✅ |
| Tables growing on disk, LastSeenAt writes, VACUUM FULL | `performance/vacuum-bloat.md` | ✅ |
| How fast should each endpoint be, deadlines and timeouts inside a request, p95 per route | `performance/api-latency-budgets.md` | ✅ |
| The nightly or bulk job takes hours: set-based chunks, chunk size by time, parallel ranges, throttling, ETA | `performance/batch-job-throughput.md` | ✅ |
| Stale data after an update: which keys to clear, cached lists and searches, generation counters, bulk imports, revoked roles | `performance/cache-invalidation.md` | ✅ |
| How many users or orders can the server take, will it survive the sale or Ramadan peak, when to scale | `performance/capacity-planning.md` | ✅ |
| Search Console says INP needs improvement, buttons feel dead: diagnose and fix slow interactions | `performance/core-web-vitals-inp.md` | ✅ |
| Showing 1–20 of 1,234,567: the total count makes the list slow, capped counts, has more, estimates | `performance/count-estimates.md` | ✅ |
| Nightly jobs overlap, run into business hours or skip on DST nights: batch windows | `performance/cron-batch-windows.md` | ✅ |
| How big will the database get, do we need more disk or RAM, sizing for a new client | `performance/database-sizing.md` | ✅ |
| Deadlock detected, requests waiting on locks, lock_timeout errors, who blocks whom, lock order across rows | `performance/deadlocks-lock-waits.md` | ✅ |
| Files stored on the VPS: stream uploads to disk, serve downloads, no half-written files | `performance/file-io-streaming.md` | ✅ |
| Arabic font loads late or makes the page jump, fonts too heavy or downloaded twice | `performance/font-loading.md` | ✅ |
| Page shows fast but clicks do nothing for seconds, hydration errors, huge RSC payload | `performance/hydration-cost.md` | ✅ |
| Transactions open for minutes: idle in transaction, provider calls inside transactions, bloat, snapshot held by exports | `performance/long-transactions.md` | ✅ |
| React Native or Expo app slow to open, stutters, killed for memory on cheap Androids | `performance/mobile-app-performance.md` | ✅ |
| Query on a partitioned table scans every month even for one day | `performance/partition-pruning.md` | ✅ |
| Catch N+1s, dropped indexes and slower releases in CI before production | `performance/perf-regression-guards.md` | ✅ |
| Query fast then slow on the same connection, generic vs custom plans, skewed tenants, prepared statement errors | `performance/plan-cache-prepared-statements.md` | ✅ |
| API slow but the database is fine, CPU at 100%, memory climbing: profile the Bun process safely | `performance/profiling-bun.md` | ✅ |
| The job queue backs up: sizing workers, batchSize and localConcurrency, bulk enqueue, provider rate limits, job table growth | `performance/queue-throughput.md` | ✅ |
| Typing lags, whole page re-renders, live list flickers: find and fix React re-renders | `performance/react-render-performance.md` | ✅ |
| Writing Redis cache code: MGET instead of loops, caching lists as ids, not-found markers, fail-fast client, value size | `performance/redis-caching-patterns.md` | ✅ |
| A report query is slow: aggregate then join, FILTER, totals in one pass, work_mem spills, per-tenant report slots | `performance/report-query-performance.md` | ✅ |
| Page loads in steps, requests or queries run one after another: remove waterfalls | `performance/request-waterfalls.md` | ✅ |
| Search shows old or deleted data, sync falls behind after imports, safe full reindex | `performance/search-index-refresh.md` | ✅ |
| The app is slow to start or never becomes ready: boot phases, config validation, lazy imports, no migrations at boot | `performance/startup-time.md` | ✅ |
| Big or slow API responses: NDJSON streaming from the database, client abort, Nginx/Bun timeouts, errors mid-stream | `performance/streaming-responses.md` | ✅ |
| Marketing wants a pixel, tag manager or chat widget without slowing or leaking the site | `performance/third-party-scripts.md` | ✅ |
| Pg_trgm search got slow: common names, similarity ordering, GIN vs GiST, fuzzy top matches, slow after import | `performance/trigram-search-performance.md` | ✅ |
| Thousands of inserts per second: GPS pings, device readings, logs; batching, dedupe, partitioned append-only tables | `performance/write-heavy-ingest.md` | ✅ |

## Testability

| Situation | File | Status |
|---|---|---|
| What to test, how much, test pyramid | `testability/test-strategy.md` | ✅ |
| Tests against a real database | `testability/integration-db.md` | ✅ |
| End-to-end and browser tests | `testability/e2e.md` | ✅ |
| Races, double spending, parallel requests | `testability/concurrency-tests.md` | ✅ |
| Fixtures, factories, seeds | `testability/test-data.md` | ✅ |
| Will this API change break the app or partners; OpenAPI drift; provider payload formats | `testability/contract-tests.md` | ✅ |
| Can the server handle launch or sale traffic; k6; performance budgets | `testability/load-tests.md` | ✅ |
| Proving WCAG for a screen: axe scans per state and locale, keyboard journeys, screen-reader pass | `testability/accessibility-tests.md` | ✅ |
| Proving which roles can call which endpoint; every route in a role matrix test, denied writes change nothing | `testability/auth-matrix-tests.md` | ✅ |
| Tests for expiry, today, daily reports and schedules: frozen clocks, Cairo midnight and DST days | `testability/clock-time-tests.md` | ✅ |
| Testing React/Next.js components and forms: four states, server validation errors, double submit, RTL | `testability/component-tests-frontend.md` | ✅ |
| Tests that fail randomly or only in CI; retries, quarantine with an owner, finding the cause | `testability/flaky-tests.md` | ✅ |
| Checking a whole generated invoice, e-invoice JSON, export or template against a reviewed golden file | `testability/golden-snapshot-tests.md` | ✅ |
| Testing a schema migration before production: old rows, drift, lint, old release on new schema, rehearsal | `testability/migration-tests.md` | ✅ |
| Faking Paymob, SMS, email or courier APIs in tests; stub servers, timeouts and failure modes, no real network | `testability/mocking-providers.md` | ✅ |
| Testing money math: rounding rule, VAT per line, splits, refunds and provider amounts with exact expected values | `testability/money-rounding-tests.md` | ✅ |
| Testing laws that must hold for every input: allocations sum, parsers never crash, normalisers idempotent (fast-check) | `testability/property-based-tests.md` | ✅ |
| Checking the new release right after deploy, before and after switching traffic, with automatic switch back | `testability/smoke-tests-post-deploy.md` | ✅ |
| Proving tenant A can never see or change tenant B's data: generated sweep over routes, lists, exports, jobs | `testability/tenant-isolation-tests.md` | ✅ |
| Client testing before go-live: scenarios from scope, severity rules, change requests and a signed acceptance | `testability/uat-checklists.md` | ✅ |
| Unit testing pricing, eligibility or parsing rules without the database; table-driven cases and boundaries | `testability/unit-tests-pure-logic.md` | ✅ |
| Catching layout and RTL breakage with screenshot comparison of key screens and printed invoices | `testability/visual-regression.md` | ✅ |
| Testing payment and courier callbacks: duplicates, parallel deliveries, tampered, stale, out of order, replays | `testability/webhook-replay-tests.md` | ✅ |

## Cost

| Situation | File | Status |
|---|---|---|
| Server size, monthly bill, "do we need a bigger server?" | `cost/infra-sizing.md` | planned |
| LLM tokens, model choice by cost | `../ai/cost-limits.md` | ✅ |
