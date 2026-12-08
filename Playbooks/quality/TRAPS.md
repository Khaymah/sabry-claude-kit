# Traps catalog

One line per trap that agents (and people) fall into, with **how to detect it mechanically** and where the fix lives. Paths are relative to `Playbooks/`.

- **Writing code:** scan the sections that match what you touched before calling the work done.
- **Reviewing code** (`code-reviewer`, `team-review`): run the Detect column on the diff; each hit is a finding unless the line carries a reason.
- **Growing it:** when a lesson (`lessons.py`) or a bug reveals a trap that is not here, add one row in the right section. Keep a row only if it can be detected or checked in under a minute.

**Enforced while writing** (`hooks/enforce-code-traps.py`, switch `code_traps`): blocked: `db` / `tx` `update` / `delete` without `.where()` (judged on the file the edit produces) and `.forEach(async`; a deliberate case passes with `// IMPORTANT: allow-where: <reason>` or `allow-foreach-async`. Reported back to the agent: sync crypto, exec or file I/O on request paths, `update` / `delete` without `.where()` on `pool` / `sql` / `knex`, query in a loop or per-item callback, `Promise.all` over a list with DB calls, nested `.find` / `.includes`, `fetch` without `signal`, `z.array` without `.max`, `select()` with no columns, float on money, empty `catch`, `console.*` in server code. A new trap that a regex can catch reliably goes into the hook with a pair of tests (trap / correct code).

**Enforced in the editor and CI** (`Templates/eslint/eslint.config.mjs`): the type-aware half of the same traps, for every contributor, not only agents.

Detect legend: `grep` = a search on the diff · `lint` = an ESLint / Biome rule · `test` = a test that fails · `look` = a short reading check.

## Database round trips

| Trap | Detect | Fix |
|---|---|---|
| Query inside a loop / `map` / per-item resolver (N+1) | `lint` `no-await-in-loop` · `test` query count 1 vs 50 rows | One `IN` / join / `with:` → `quality/performance/query-performance.md` |
| `Promise.all(items.map(query))` | `grep` `Promise.all(.*map(` near `db.` | One batched query |
| Insert / update per row in a loop | `grep` `insert(` or `update(` inside `for` | Multi-row insert, `ON CONFLICT` upsert → `quality/performance/round-trips.md` |
| Settings or reference data read from the DB per request | `test` query log shows `SystemSettings` during a request | Load all at boot, read from memory snapshot → `quality/performance/round-trips.md` |
| Two related settings read at different moments | `look` provider name and key read separately | `GetSettings([...])` from one snapshot |
| `SELECT *` on lists | `grep` `select().from(` in list services | Select the shown columns |
| Filtering / sorting in JS after loading rows | `grep` `.filter(` / `.sort(` on query results | `WHERE` / `ORDER BY` in SQL |
| `COUNT(*)` on a big table every page | `grep` `count(` in list endpoints | Estimate, cached counter or "has more" |
| `IN ()` with an empty list or 10k ids | `test` empty and huge input | Skip when empty; chunk or `= ANY($1)` |
| Missing index on a joined / filtered FK | `look` schema diff · `EXPLAIN` shows Seq Scan | Index; composite: equality columns first |
| Offset pagination on a growing table | `grep` `.offset(` | Keyset for new endpoints or a measured problem; an existing contract keeps its params with `Id` tiebreaker and `Limit` cap |
| `ILIKE '%term%'` without trigram index | `grep` `ilike` | `pg_trgm` GIN or full-text |
| Prefix search as `LIKE $1 \|\| '%'` on a bound parameter | `look` `EXPLAIN` under `plan_cache_mode = force_generic_plan` shows Seq Scan | Only a custom plan can use a pattern index; a `COLLATE "C"` range (`>= $1 AND < $1 \|\| chr(1114111)`) on a `COLLATE "C"` index works in both → `domains/saas/reseller-partner-hierarchies.md` |
| `text_pattern_ops` index expected to serve `ORDER BY` | `look` `EXPLAIN` shows a Sort above the scan | It serves only `LIKE 'x%'` under a non-`C` collation (`C.UTF-8` included); sort through a `COLLATE "C"` or default-collation btree |
| GIN (trigram, jsonb, tsvector) search with a small `LIMIT` | `look` `EXPLAIN ANALYZE`: Bitmap Index Scan `actual rows` far above the limit | A bitmap scan reads every match before `LIMIT` (11,809 rows for `LIMIT 5` on PG16); require a longer term or cap the set, GiST KNN for top-N → `quality/performance/trigram-search-performance.md` |

## Data correctness

| Trap | Detect | Fix |
|---|---|---|
| `update()` / `delete()` without `.where()` | `grep` `.update(` / `.delete(` lines without `.where(` | Always `.where()` → `Stacks/Database.md` §4 |
| Soft-delete filter forgotten | `grep` queries on soft-deletable tables without `NotDeleted(` or the project's equivalent helper | One shared helper |
| Read-check-write (stock, balance, coupon) | `look` `SELECT` then `UPDATE` of the same row · `test` parallel requests | Atomic conditional update / `FOR UPDATE` / constraint → `backend/data/concurrency.md` |
| Money in floats | `grep` `parseFloat\|toFixed\|real\|double` on money | Integer minor units → `backend/data/money.md` |
| Network call inside a DB transaction | `look` `fetch(` / provider call inside `db.transaction(` | Call outside; outbox or job |
| Timestamps without time zone | `grep` `timestamp(` without `withTimezone: true` | `timestamptz` for new columns; no migration of existing columns without a plan |
| Duplicate submits create duplicates | `test` double POST | Unique natural key / idempotency key → `backend/reliability/idempotency.md` |
| Migration that locks a big table | `look` `ALTER TABLE … NOT NULL` / index without `CONCURRENTLY` | Expand → migrate → contract → `backend/data/migrations.md` |
| Unique key or index on a business column without `TenantId` (codes, references, ledger movement keys) | `grep` `uniqueIndex(` / `UNIQUE (` lines without `TenantId` in a tenant table | `TenantId` first in the key → `backend/data/unique-business-keys.md` |
| `FOR UPDATE OF` naming one table in a join whose other rows the write also decides on | `grep` `FOR UPDATE OF` in a query with `JOIN` · `look` which tables the following `UPDATE`s touch | List every table whose rows the write depends on (`FOR UPDATE OF S, B`) → `backend/data/concurrency.md` |
| Unique index on a partitioned table without the partition key | `test` the migration fails with `0A000` | Add the partition key; where that breaks the dedupe key, do not partition that table → `backend/data/partitioning-time-series.md` |
| Exclusion constraint `WITH =` on a nullable column | `test` two overlapping rows with `NULL` there both insert | `NOT NULL`, or `COALESCE` to a sentinel inside the constraint → `domains/booking/double-booking.md` |
| GiST index or exclusion with `=` on a uuid / int column (`("TenantId", "Location")`) | `test` the migration fails with `42704 no default operator class` | `CREATE EXTENSION btree_gist` in an earlier migration |
| Keyset cursor holding a JS `Date` for a microsecond `timestamptz` | `test` two rows in the same millisecond: the page repeats forever | `timestamptz(3)` columns, or the cursor as the database's text value → `backend/api/pagination.md` |

## PostgreSQL parameters and Drizzle

| Trap | Detect | Fix |
|---|---|---|
| Parameterised expression repeated in `SELECT` and `GROUP BY` (`AT TIME ZONE ${Zone}` twice) | `test` PostgreSQL answers `42803` | `GROUP BY 1` or a subquery: each `${}` is a separate parameter → `backend/data/time-zones.md` |
| Untyped parameter under `UNION` or `SELECT DISTINCT` | `test` `42804` / `42883` (`text` vs `uuid` / `timestamptz`) | Cast it: `${Id}::uuid`, `${At}::timestamptz` |
| JS `Date` in a raw Drizzle `sql` template with postgres-js | `test` throws `The "string" argument must be of type string` (Bun SQL accepts it) | `${D.toISOString()}::timestamptz` |
| `db.execute()` row field used as a `Date` | `test` `typeof Row.At` is `"string"` with Drizzle + postgres-js (Bun SQL returns `Date`) | `new Date(Row.At)` at the edge, or the query builder, which maps column types |
| `Tx.execute<TRow>()` with Bun SQL trusted for row types | `look` hover: rows are `Record<string, any>[]`; the type argument does nothing | Parse rows with a schema or the query builder |
| SQLSTATE read from `Err.code` | `grep -E '\.code ===? "[0-9]{2}[0-9A-Z]{3}"'` | `PgCode` (`cause.errno ?? cause.code ?? code`): Drizzle 0.44+ wraps the driver error, Bun SQL puts the code on `errno` → `backend/data/advisory-locks.md` |
| `DrizzleQueryError` logged, tracked or returned as is (`{ err }`, `.message`, `captureException`) | `test` forced duplicate insert, then `grep 'Failed query'` in logs and tracker | Its `message`, `stack`, `query` and `params` hold the SQL and every bound value: `ErrFields` / `DbErrorFields` (SQLSTATE, table, constraint) → `quality/observability/logging.md` |
| One multi-row insert of a user-sized list (`EnqueueMany` of 13,200 jobs × 5 columns) | `test` postgres.js throws `MAX_PARAMETERS_EXCEEDED` past 65,534 parameters | Chunk inside the helper (1,000 rows per statement) → `backend/reliability/background-jobs.md` |
| `CREATE INDEX CONCURRENTLY` in a `drizzle-kit migrate` file | `grep` `CONCURRENTLY` in the migrations folder | Pending files run in one transaction, where it fails: the online step, then check `indisvalid` → `devops/migrations-in-deploy.md` |
| Drizzle migration older than the last applied one (late merge), or an applied file edited | `look` file timestamps vs `drizzle.__drizzle_migrations` | The migrator applies only files newer than the last `created_at` and never re-checks hashes: both are skipped silently; add a new file → `quality/testability/migration-tests.md` |

## Jobs and scheduling

| Trap | Detect | Fix |
|---|---|---|
| Repeating job enqueued with a permanent Outbox `DedupeKey` (`Reindex:<Entity>`) | `grep` `DedupeKey` on jobs that recur | The first row blocks every later run: `singletonKey` on a `stately` queue or a dated key → `backend/reliability/background-jobs.md` |
| `DedupeKey` passed to `Enqueue` | `grep` `Enqueue(` lines containing `DedupeKey` | `Enqueue` has no `DedupeKey` parameter (the 5th is `SingletonKey`): `EnqueueMany` → `backend/reliability/background-jobs.md` |
| pg-boss job that can run past `expireInSeconds` (default 15 min) | `look` long or chunked handlers without the option | The supervisor fails it and a retry starts while the first run still works: set it above the longest run, or split the work → `quality/performance/cron-batch-windows.md` |
| More pg-boss workers to raise throughput | `test` jobs/s against `localConcurrency` | Each worker fetches once per max(handler time, `pollingIntervalSeconds`): size by the formula → `quality/performance/queue-throughput.md` |

## Memory

| Trap | Detect | Fix |
|---|---|---|
| Whole table loaded for export / job | `grep` `select().from(` without `.limit(` in exports and jobs | Keyset batches + stream → `quality/performance/memory.md` |
| Global `Map` / array growing per request | `grep` module-level `new Map(` / `[]` that gets `.set` / `.push` in handlers | LRU with `max` + `ttl` |
| No body size limit | `test` 20 MB body → expect 413 | `bodyLimit` + Nginx `client_max_body_size` |
| Upload read fully into memory | `grep` `arrayBuffer()` / `formData()` on upload routes | Stream or presigned upload → `backend/files/uploads.md` |
| Listener / interval per request never removed | `grep` `setInterval(` / `.on(` inside handlers | Clear on close; `AbortController` |

## CPU and event loop

| Trap | Detect | Fix |
|---|---|---|
| `*Sync` call on a request path | `grep -E "Sync\("` | Async API → `quality/performance/event-loop-cpu.md` |
| Nested scan (`map` + `find` / `includes`) over user-sized lists | `grep` `.find(` / `.includes(` inside `.map(` | `Map` / `Set` lookup |
| Unbounded arrays / strings in input | `grep` `z.array(` / `z.string(` without `.max(` | `.max()` in schemas |
| Catastrophic regex on user input | `lint` `regexp/no-super-linear-backtracking` | Linear regex, length cap |
| Heavy work (PDF, Excel, images) in the request | `look` generator libraries called in controllers | Background job or worker |

## Async and errors

| Trap | Detect | Fix |
|---|---|---|
| Promise not awaited (floating) | `lint` `@typescript-eslint/no-floating-promises` | `await`, or hand it to the job queue |
| `async` callback in `forEach` | `lint` `@typescript-eslint/no-misused-promises` | `for … of` or `Promise.all` with a limit |
| Empty `catch` / catch that only logs and continues wrongly | `grep -E "catch \([^)]*\) \{\s*\}"` | Handle or rethrow → `quality/reliability/error-handling.md` |
| Unbounded `Promise.all` over a dynamic list | `grep` `Promise.all(` + `.map(` | `p-limit` |
| Outbound call without timeout | `grep` `fetch(` without `signal` | `AbortSignal.timeout(ms)` → `quality/reliability/timeouts-retries.md` |
| Retry of a non-idempotent call | `look` retry wrapper around POST to a provider | Idempotency key downstream, or no retry |
| `setTimeout` used for scheduled business work | `grep` `setTimeout(` outside tests and monitors | Database-backed job |
| `async` WebSocket `onMessage` that can throw (Hono `upgradeWebSocket` on Bun) | `test` throw inside it: `unhandledRejection`, `App.onError` never runs | `try/catch` inside the handler; with exit-on-unhandled-rejection one bad message restarts the process and drops every socket → `backend/api/websockets.md` |
| GraphQL Yoga with its default logger | `test` a resolver DB error prints `Failed query` and the parameters on the console | Yoga logs the unmasked error: pass `logging` with the project logger and `ErrFields` → `Stacks/GraphQL.md` |
| A test compares a whole error body including `RequestId` | `grep` `toEqual(` on error bodies | `RequestId` differs per request: compare `Code` and `Details`, match `RequestId` by format |

## Security quick checks

| Trap | Detect | Fix |
|---|---|---|
| String-built SQL | `grep` `` sql.raw( `` / template literals into queries | Parameters |
| Resource fetched by id without owner / tenant check (IDOR) | `look` `findFirst({ where: eq(X.Id, Id) })` with no user / tenant condition | Scope every query → `backend/auth/rbac.md` |
| Secret or token in logs | `test` grep logs after auth flows | Logger redaction → `quality/observability/logging.md` |
| Different response for "user exists" | `test` known vs unknown email | One generic answer → `backend/auth/password-reset.md` |
| `Bun.env` / `process.env` read outside config | `grep` `env\.` outside `Config/Env.ts` | `GetSetting` → `Stacks/Database.md` §1 |
| Allowlist or lookup object read with `Obj[Input]` / `Input in Obj` | `grep` `\[.*(Query\|Body\|Input\|Param).*\]` on a plain object literal | `Object.hasOwn` or a `Map`; `constructor` / `__proto__` resolve on plain objects → `security/injection.md` |
| pino `redact` path with one `*` expected to match any depth | `grep` `redact` paths with a single `*.` · `test` log a nested secret | List each depth (`K`, `*.K`, `*.*.K`) → `quality/observability/logging.md` |
| AES-GCM decrypt without a fixed tag length | `grep` `createDecipheriv("aes-` without `authTagLength` | `{ authTagLength: 16 }` on cipher and decipher → `security/personal-data.md` |
| Secret or token passed as a `curl` argument (URL, `-H`, `-d`) in scripts | `grep` `curl` lines containing `$(cat` / `TOKEN` / `bot` | Feed it through `-K -` (stdin) or a `0600` config file; arguments show in `ps` → `devops/monitoring-logs.md` |
| `NOPASSWD: ALL` (or a shell, editor or `tee` that gives root) in sudoers for the deploy user | `grep` `NOPASSWD` in `/etc/sudoers.d/` | Name each command it may run → `devops/vps-setup.md` |
| `next.config` `env` holding a secret | `grep` `env:` in `next.config.*` | Every key there is inlined into the browser bundle at build: server-only values from runtime env → `frontend/env-config-client.md` |
| react-native-webview `originWhitelist` trusted to route every navigation through `onShouldStartLoadWithRequest` | `look` the WebView props | A URL outside it goes to `Linking.openURL` without calling the handler (14.0.1 source): list only allowed origins and treat the rest as external → `mobile/gateway-payments-webview.md` |
| license-checker `--onlyAllow "MIT;…"` as the licence gate | `test` a package licensed `(MIT AND GPL-3.0)` | Substring match passes it (and `MIT*` guesses): parse SPDX expressions → `practices/open-source-licences.md` |
| Nginx `map $http_upgrade` maps the non-upgrade case to `close` with an upstream `keepalive` | `grep` `close;` in the `map` block | Empty string `""`, so the header is not sent and keepalive works → `devops/nginx-tls.md` |

## Runtime, Intl and libraries

| Trap | Detect | Fix |
|---|---|---|
| `Intl.supportedValuesOf("timeZone")` as the zone allow-list | `test` `"UTC"`: present on Bun 1.4, absent on Node 22 | Validate with `new Intl.DateTimeFormat("en", { timeZone })` in `try` → `backend/data/time-zones.md` |
| Hijri calendar named `islamic` or `islamic-rgsa` | `test` `resolvedOptions().calendar` on Bun and Node | Bun maps `islamic` to `islamic-tbla` (a day off from Node) and `islamic-rgsa` silently to `gregory`: name `islamic-umalqura` and assert it at startup → `domains/egypt/hijri-dates.md` |
| fast-check v4 `fc.string()` used to fuzz text parsers | `look` the generator | ASCII only (code points 0–126): `fc.string({ unit: "grapheme" })` → `quality/testability/property-based-tests.md` |
| mustache.js rendering stored or tenant-made templates | `grep` `Mustache.render(` with a template from the DB | Every parsed template is cached forever: `Mustache.templateCache = undefined` or an LRU |
| `libphonenumber-js/min` `isValidPhoneNumber(X, "EG")` as the Egyptian mobile check | `test` `0101234567` (old 10 digits) and `+971501234567` | `/min` accepts both (the default country does not limit `+` numbers): `NormalizePhone` → `domains/egypt/phone-numbers.md` |
| Arabic diacritics stripped with `[\u064B-\u0670]` | `test` `"١٢٣"` comes back empty | The range holds the Arabic-Indic digits U+0660–U+0669: `[\u064B-\u065F\u0670]` → `domains/egypt/arabic-text-search.md` |

## Frontend and display

| Trap | Detect | Fix |
|---|---|---|
| Server code imports a value (constant, function) from a `"use client"` file | `look` server imports of client modules | It gets a client reference, not the value: move shared values to a plain module → `frontend/server-actions-rsc.md` |
| TipTap 3 `editor.isActive()` read during render | `look` toolbar components | `useEditor` no longer re-renders per transaction (`shouldRerenderOnTransaction` is off): `useEditorState` with a selector → `frontend/rich-text-editor.md` |
| Tailwind v4 project CSS written outside any `@layer` | `look` global CSS files | Unlayered rules beat every utility whatever their specificity: resets in `@layer base`, overrides in `@layer components` |
| Minus sign or `+20` phone shown inside Arabic text | `look` the rendered RTL page | The bidi algorithm moves the sign to the other end: `<bdi>` or U+2066…U+2069 around the value → `frontend/rtl-i18n.md` |

## Ops and process supervision

| Trap | Detect | Fix |
|---|---|---|
| A stray `kill <pid>` on a `Restart=on-failure` service | `grep` `kill ` / `pkill` in scripts and runbooks | Death by `SIGTERM`, `SIGINT`, `SIGHUP` or `SIGPIPE` counts as clean, so the service stays down: stop and restart only through `systemctl` → `devops/process-manager-systemd.md` |
| Next.js under systemd without `SuccessExitStatus=143` | `test` `systemctl stop web@3100` leaves the unit `failed` | `next start` exits 143 after a `SIGTERM` shutdown: `SuccessExitStatus=143` → `devops/nextjs-self-hosting.md` |

## Observability

| Trap | Detect | Fix |
|---|---|---|
| `console.log` in server code | `grep` `console\.` | Project logger → `quality/observability/logging.md` |
| Error logged at every layer | `look` `log.error` before `throw` | Log once where handled |
| Health check touching the DB | `look` `/health` handler | DB only in `/ready` → `quality/observability/health-checks.md` |
| Client-supplied value (raw path, method, header, tenant slug, user id) as a metric label | `grep` label values built from `c.req` / headers | Route pattern, closed method set, status class only → `quality/observability/metrics.md` |
| Scheduled job with no success heartbeat | `look` timer units / job definitions | Heartbeat ping → `quality/observability/alerting.md` |
