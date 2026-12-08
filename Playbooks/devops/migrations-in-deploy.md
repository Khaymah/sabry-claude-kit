# Running migrations in the deploy

- **Situation:** "where do migrations run in the release", two servers ran the migration at once, `CREATE INDEX CONCURRENTLY cannot run inside a transaction block`, a merged branch's migration never ran, "permission denied for table" after a migration, the app started against an old schema, a migration waiting on a lock froze the deploy.
- **Skip when:** what a migration may contain (expand/contract, `NOT VALID`, backfills): `backend/data/migrations.md` and `backend/data/large-table-migrations.md`; the release switch itself: `devops/deploy-zero-downtime.md`. This file is the runner and its place in the deploy.
- **Decision:** `bun run db:migrate` runs once per release from the deploy script, before the switch, as the `app_migrator` role over a direct connection (never PgBouncer), holding a Postgres advisory lock with `lock_timeout` and a bounded retry; statements that cannot run in a transaction live in `drizzle-online/` and run one per file after the transactional migrations; the app refuses to boot when the database is behind its own migrations journal. Role, folder and lock names are defaults when the project has none; one runner at a time and no DDL rights for the app role are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any deployed database: separate migrate step before the switch, advisory lock, timeouts, separate migrator role |
| Standard | Production: online folder for `CONCURRENTLY`, journal order check and drift check in CI, boot check, retry on lock timeout |
| Advanced | Large data or several app servers: migration timings on an anonymised production-size copy, online steps in their own release |

## Rules

### Minimum — always, never cut

- Migrations never run on app boot or from a worker; only the deploy step runs them, from the new release directory, before any instance of it serves traffic.
- The runner uses its own client with `max: 1` and `max_lifetime: null` to `MIGRATION_DATABASE_URL` (port `5432`, not PgBouncer): the advisory lock and `SET` are session state and need one real connection that postgres.js never recycles mid-run (its default lifetime is 30–60 minutes).
- `pg_try_advisory_lock` on a fixed key, tried for up to 60 s, then exit "another migration is running"; the host `flock` in the deploy script does not cover a second server.
- `lock_timeout = '5s'`, `statement_timeout = '60s'` for the transactional migrations; a `55P03` (lock not available, read through `PgCode`: `cause.errno ?? cause.code ?? code`) is retried 3 times 10 s apart, then the deploy fails with the old release still serving. Online files run with `lock_timeout = '10min'` and no statement timeout: `CONCURRENTLY` waits for every older transaction but never blocks writes.
- `app_migrator` owns the schema; the app role `app` has only `SELECT, INSERT, UPDATE, DELETE` through `ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator`, so tables created later are usable by the app and never droppable by it.
- `MIGRATION_DATABASE_URL` lives in `/etc/app/migrate.env` (owner `deploy`, mode `600`), separate from the app's `/etc/app/app.env`.
- Drizzle's `migrate()` applies all pending files in one transaction and treats a file as pending only when its journal `when` is newer than the newest applied one. A migration merged with an older timestamp is skipped silently, so branches regenerate their migration on top of `main` instead of hand-merging `meta/_journal.json`.

### Standard — adds

- CI fails when journal `when` values are not strictly increasing in file order, and when `drizzle-kit generate` produces any new file (schema and migrations drifted).
- `CREATE INDEX CONCURRENTLY` and other non-transactional statements go to `drizzle-online/<NNNN>_<IndexName>.sql`, one statement per file, `IF NOT EXISTS`; the runner records each in `OnlineMigrations` and drops an `INVALID` leftover of that index before retrying.
- Boot check: the app compares the newest applied `created_at` in `drizzle.__drizzle_migrations` with the newest `when` in its bundled journal and exits non-zero when the database is behind; an older release (rollback) on a newer schema still boots.
- The deploy summary records each migration's name and duration; one over 5 s on staging is reviewed before it reaches production.

### Advanced — adds

- Run the release's migrations against an anonymised production-size copy first and record the timings (`devops/staging-environment.md`).
- An online step expected to run over 10 minutes ships alone in its own release in a quiet window; the code that needs the index ships in the next one.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two app servers deploy the same release at once | The advisory lock admits one; the other waits up to 60 s, finds nothing pending, and continues (or exits "another migration is running" and its deploy is retried); neither applies a file twice |
| Branch migration `0012` has an older `when` than `0013` already applied in production | CI's journal-order check fails the PR; without it the file would never run and the next release would crash on a missing column |
| `CREATE INDEX CONCURRENTLY` put in a normal migration | The whole transaction fails with "cannot run inside a transaction block", nothing is applied, the deploy stops before the switch |
| Online index build interrupted (deploy killed) | The index exists as `INVALID`; the next run drops it with `DROP INDEX CONCURRENTLY` and builds it again |
| A long report query holds a lock the migration needs | `lock_timeout` fires after 5 s, the runner retries 3 times, then fails; users never queue behind the migration's lock |
| Online `CREATE INDEX CONCURRENTLY` while a 3-minute report transaction is open | It waits for that transaction (online `lock_timeout` is 10 min) and then builds; with the 5 s transactional timeout it would fail with `55P03` and leave an `INVALID` index |
| Runner pointed at PgBouncer in transaction mode | Advisory lock and `SET` land on random server connections; the rule is a direct `5432` URL and the runner refuses a URL with port `6432` |
| Migration creates table `Refunds`; app gets "permission denied" | Default privileges grant DML to `app` for every table `app_migrator` creates; verified by a test insert as `app` on staging |
| SQL injection in the app sends `DROP TABLE "Orders"` | `app` owns nothing: `ERROR: must be owner of table Orders` (SQLSTATE `42501`), logged, nothing dropped |
| Someone starts the new release by hand before migrating | Boot check sees the database behind the journal and exits non-zero naming the step to run |
| Data at 100×: index on a 50M-row table takes 25 minutes | It is an online file in its own release, run in a quiet window; the transactional part of other deploys stays under a minute |
| Twice / parallel: the same release's migrate step re-run after a failed health check | Nothing pending, online files already recorded: a no-op in under a second |

## Example — Standard, `src/db/migrate.ts`

```ts
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"

const LOCK_KEY = 73140520
const Url = new URL(process.env.MIGRATION_DATABASE_URL!)
if (Url.port === "6432") throw new Error("migrations must connect to Postgres directly, not PgBouncer")
const Sql = postgres(Url.toString(), { max: 1, max_lifetime: null, onnotice: () => {} })
const PgCode = (Err: unknown) => { const C = (Err as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (Err as { code?: string }).code }

async function RunOnline() {
  await Sql`CREATE TABLE IF NOT EXISTS "OnlineMigrations" ("Name" text PRIMARY KEY, "AppliedAt" timestamptz NOT NULL DEFAULT now())`
  await Sql`SET statement_timeout = 0`
  await Sql`SET lock_timeout = '10min'`
  const Files = [...new Bun.Glob("*.sql").scanSync("./drizzle-online")].sort()
  for (const File of Files) {
    const Index = /^\d{4}_([A-Za-z0-9_]+)\.sql$/.exec(File)?.[1]
    if (!Index) throw new Error(`bad online migration name: ${File}`)
    const [Done] = await Sql`SELECT 1 FROM "OnlineMigrations" WHERE "Name" = ${File}`
    if (Done) continue
    const [Invalid] = await Sql`SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ${Index} AND NOT i.indisvalid`
    if (Invalid) await Sql.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${Index}"`)
    await Sql.unsafe(await Bun.file(`./drizzle-online/${File}`).text())
    await Sql`INSERT INTO "OnlineMigrations" ("Name") VALUES (${File})`
  }
}

async function Main() {
  await Sql`SET lock_timeout = '5s'`
  await Sql`SET statement_timeout = '60s'`
  let Got = false
  for (let I = 0; I < 60 && !Got; I++) {
    const [Row] = await Sql`SELECT pg_try_advisory_lock(${LOCK_KEY}) AS "Got"`
    Got = Row.Got
    if (!Got) await Bun.sleep(1000)
  }
  if (!Got) throw new Error("another migration is running")
  try {
    for (let Attempt = 1; ; Attempt++) {
      try { await migrate(drizzle(Sql), { migrationsFolder: "./drizzle" }); break }
      catch (Err) { if (PgCode(Err) !== "55P03" || Attempt === 3) throw Err; await Bun.sleep(10_000) }
    }
    await RunOnline()
  } finally {
    await Sql`SELECT pg_advisory_unlock(${LOCK_KEY})`
    await Sql.end()
  }
}

await Main()
```

```sql
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app;
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app;
GRANT USAGE ON SCHEMA drizzle TO app;
GRANT SELECT ON drizzle.__drizzle_migrations TO app;
```

`db:migrate` is `bun run src/db/migrate.ts` (or the built file); the deploy script sources `/etc/app/migrate.env` before it. Each online file holds a single statement: a multi-statement string runs as one implicit transaction and `CONCURRENTLY` fails there too. drizzle-orm 0.44+ throws `DrizzleQueryError` whose own `code` is empty and whose `cause.code` is `55P03`, hence `PgCode`; its `message` holds the SQL, so the deploy log shows migration text, never app data. Re-check the "pending by timestamp" behaviour when upgrading Drizzle across majors. Other stacks: Prisma `migrate deploy` takes its own advisory lock but has the same `CONCURRENTLY` limits; Laravel `migrate --isolated` locks through the cache store.

## Verify

- [ ] `[M]` Two `bun run db:migrate` started together: one prints "another migration is running" or waits, the schema is applied once.
- [ ] `[M]` As `app`: `DROP TABLE "Orders"` fails with `must be owner of table Orders` (`42501`); a fresh table created by a migration accepts an insert as `app`.
- [ ] `[S]` A PR whose journal `when` goes backwards, or whose schema changed without a generated file, fails CI.
- [ ] `[S]` Kill an online index build midway, rerun: the invalid index is dropped and rebuilt, `indisvalid` is true.
- [ ] `[S]` Starting a release whose migration has not run exits non-zero with the message.
- [ ] `[A]` Timings from the production-size rehearsal are in the release notes.

## Pitfalls

- **`migrate()` called in `server.ts`** → two instances race and a failed migration crash-loops the API → deploy step only.
- **Migrator connects through PgBouncer** → lock and timeouts silently not applied → direct connection.
- **App role owns the tables** → an injection can `DROP` them → `app_migrator` owns, `app` gets DML.
- **Hand-merged `_journal.json`** → a migration silently skipped → regenerate on top of `main`.

## Related

`backend/data/migrations.md` · `backend/data/large-table-migrations.md` · `devops/deploy-zero-downtime.md` · `devops/pgbouncer-setup.md` · `devops/ci-cd.md` · `backend/data/advisory-locks.md`
