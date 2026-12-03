# Installing and running PgBouncer

- **Situation:** "add PgBouncer", `FATAL: sorry, too many clients already` with several app instances or servers, set up `pgbouncer.ini`, `prepared statement "s1" does not exist`, notifications stopped arriving after adding PgBouncer, login fails through PgBouncer after a password change, requests hang waiting for a connection.
- **Skip when:** whether PgBouncer is needed at all (`devops/postgres-ops.md`: only when connections are the proven limit); app-side pool sizes and transaction rules (`quality/performance/connection-pooling.md`); managed Postgres whose provider pooler you use (keep the direct-connection list below).
- **Decision:** PgBouncer from the distribution package on the database server, listening on `127.0.0.1:6432` (plus the private IP when app servers are remote, with client TLS), in transaction mode with `default_pool_size = 20`, a hard `max_db_connections`, `query_wait_timeout = 5` so waiting fails fast, and SCRAM secrets in `userlist.txt` generated from `pg_authid`; the app's request and job queries go through it, while migrations, `LISTEN` listeners and pg-boss connect directly to `5432`. Pool numbers are defaults when the project has none; the direct-connection list and no session state through PgBouncer are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Do not install it; size the app pools (`devops/postgres-ops.md`) |
| Standard | Several instances or servers hit `max_connections`: one PgBouncer, transaction mode, direct URL for the session-bound clients, `SHOW POOLS` checked |
| Advanced | Many servers or heavy load: client TLS on the private network, two PgBouncers with `so_reuseport`, alert on clients waiting |

## Rules

### Minimum — always, never cut

- `listen_addr = 127.0.0.1` (add the private IP only for remote app servers); 6432 is never public, and `auth_type = scram-sha-256`, never `trust` or `md5`.
- `pool_mode = transaction`. Session mode gives no gain over direct connections for this app; statement mode breaks transactions.
- Two URLs in the app's environment: `DATABASE_URL` → `:6432` for request and job queries; `DIRECT_DATABASE_URL` → `:5432` for `LISTEN` listeners (`backend/data/system-settings-table.md`, `backend/api/realtime-sse.md`) and pg-boss. Migrations use `MIGRATION_DATABASE_URL`, also direct (`devops/migrations-in-deploy.md`).
- Nothing session-level through PgBouncer: no `SET` (use `set_config(…, true)` or `SET LOCAL`; PgBouncer restores only `client_encoding`, `DateStyle`, `TimeZone`, `standard_conforming_strings` and `application_name` per client, plus any `track_extra_parameters`), no `pg_advisory_lock` (use `pg_advisory_xact_lock`), no temp tables or `WITH HOLD` cursors across transactions; postgres.js `prepare: false` (`quality/performance/connection-pooling.md`).
- Budget: `max_db_connections` + direct connections (listeners per instance, pg-boss pool, migrator, 10 admin) stays under `max_connections`.

### Standard — adds

- `default_pool_size = 20`, `reserve_pool_size = 5` after `reserve_pool_timeout = 3`, `max_db_connections = 40`, `max_client_conn = 1000`, and a systemd drop-in `LimitNOFILE=4096` so the client limit is reachable.
- `query_wait_timeout = 5`: a client waiting longer gets an error (message `query_wait_timeout`, SQLSTATE `08P01`, on `err.cause` under drizzle-orm 0.44+; the connection is closed and the pool replaces it) instead of hanging for the 120 s default; the app maps it to `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`).
- `idle_transaction_timeout = 60` as a second net behind Postgres's `idle_in_transaction_session_timeout` (`devops/postgres-ops.md`).
- `userlist.txt` holds SCRAM secrets read from `pg_authid` by a script (owner `postgres`, mode `640`); after any password change for a pooled role the script runs and PgBouncer reloads.
- Admin console only from localhost with a dedicated `admin_users` entry; check `SHOW POOLS` (`cl_waiting`, `maxwait`) when latency rises, and alert when `cl_waiting` stays above 0 for a minute.
- Config changes use `systemctl reload pgbouncer` (no dropped clients); a restart drops in-flight transactions and happens in the patch window (`devops/os-patching.md`).

### Advanced — adds

- Remote app servers: `client_tls_sslmode = require` with a certificate, and ufw opening 6432 only to the app servers' private IPs (`devops/scaling-out-multi-server.md`).
- When one PgBouncer process saturates a core, run two with `so_reuseport = 1` on the same port.
- Keep postgres.js at `prepare: false` even though PgBouncer 1.21+ can track protocol-level prepared statements (`max_prepared_statements`; its default differs by version, check `SHOW CONFIG`); turn driver preparing on only after the concurrency suite passes through PgBouncer (`quality/performance/connection-pooling.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 8 instances × pool 15 = 120 client connections | All accepted (`max_client_conn 1000`); at most 20 (+5 reserve) server connections per user and database, capped at 40 overall |
| Burst exceeds the pool for more than 5 s | Waiting clients get the `query_wait_timeout` error; the app answers `503 OVERLOADED` with `Retry-After`, the database is not overloaded |
| `SET statement_timeout = 0` or `SET app.tenant_id = …` run through PgBouncer | Stays on that server connection and applies to whichever client gets it next; use `SET LOCAL` / `set_config(…, true)` inside the transaction (`TimeZone` is the exception PgBouncer restores per client, and zones are still applied per query, `backend/data/time-zones.md`) |
| A job takes `pg_advisory_lock` through PgBouncer | The lock sits on a server connection now serving other clients and may never be released; transaction-level locks only (`backend/data/advisory-locks.md`) |
| Settings listener connected through `:6432` | Notifications arrive on random connections or not at all; the listener uses `DIRECT_DATABASE_URL` |
| `prepared statement "…" does not exist` after enabling PgBouncer | postgres.js still prepares; `prepare: false` fixes it |
| Password of `app` rotated in Postgres only | PgBouncer rejects logins with the old secret; the rotation runbook regenerates `userlist.txt` and reloads in the same step |
| Attacker on the internet scans 6432 | Listening on localhost (or private IP with ufw) only; nothing answers publicly |
| Tenant context through PgBouncer under 200 concurrent requests | `set_config('app.tenant_id', …, true)` inside each transaction; nothing leaks between tenants (`security/row-level-security-postgres.md`) |
| Data at 100×: 20 instances × pool 15 = 300 client connections, 6,000 queries/s | Under `max_client_conn 1000`; 40 server connections carry it while transactions stay under about 5 ms; when the PgBouncer core saturates, a second process with `so_reuseport` shares the port |
| Twice / parallel: two config edits reloaded close together | Each `reload` re-reads the files and the last one wins; clients stay connected; the PgBouncer log is checked after each reload for rejected settings |

## Example — Standard, `/etc/pgbouncer/pgbouncer.ini`

```ini
[databases]
app = host=127.0.0.1 port=5432 dbname=app

[pgbouncer]
listen_addr = 127.0.0.1
listen_port = 6432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
admin_users = pgbouncer_admin
pool_mode = transaction
max_client_conn = 1000
default_pool_size = 20
reserve_pool_size = 5
reserve_pool_timeout = 3
max_db_connections = 40
query_wait_timeout = 5
idle_transaction_timeout = 60
server_idle_timeout = 600
ignore_startup_parameters = extra_float_digits
```

```bash
set -euo pipefail
Tmp=$(mktemp /etc/pgbouncer/userlist.XXXXXX)
runuser -u postgres -- psql -XAtq -c "SELECT format('\"%s\" \"%s\"', rolname, rolpassword) FROM pg_authid WHERE rolname IN ('app') AND rolpassword LIKE 'SCRAM-SHA-256\$%'" > "$Tmp"
cat /etc/pgbouncer/admin.userlist >> "$Tmp"
chown postgres:postgres "$Tmp"
chmod 640 "$Tmp"
mv -f "$Tmp" /etc/pgbouncer/userlist.txt
systemctl reload pgbouncer
```

```ts
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"

export const Sql = postgres(process.env.DATABASE_URL!, { max: 15, idle_timeout: 20, prepare: false, connection: { application_name: "web" } })
export const db = drizzle(Sql)
export const DirectSql = postgres(process.env.DIRECT_DATABASE_URL!, { max: 1, connection: { application_name: "web-listen" } })
```

The script turns `pg_authid` rows into `"app" "SCRAM-SHA-256$4096:…"` lines; `admin.userlist` holds the console user's SCRAM line (generated once, no Postgres role needed). `app`'s password must be stored as SCRAM in Postgres (`password_encryption = scram-sha-256`, the default since PG14). `DirectSql` is the client whose `listen` the settings and SSE code use; pg-boss gets its own direct connection string. Add `LimitNOFILE=4096` with `systemctl edit pgbouncer`. The new URLs are added to `/etc/app/app.env` through the env-change flow of `devops/env-config-management.md`. Other stacks: node-postgres needs no prepared-statement change unless it names queries; Prisma uses `?pgbouncer=true` on the pooled URL and `directUrl` for migrations.

## Verify

- [ ] `[M]` `ss -ltn | grep 6432` shows `127.0.0.1` (and the private IP only when intended).
- [ ] `[M]` `psql -h 127.0.0.1 -p 6432 -U app app -c 'select 1'` works; the same with a wrong password fails.
- [ ] `[S]` Under a load test, `SHOW POOLS` shows `sv_active` at most 20 per pool and `SELECT count(*) FROM pg_stat_activity` stays under the budget.
- [ ] `[S]` Changing a setting still reaches every instance (the listener is on the direct URL).
- [ ] `[S]` With the pool held busy, a request fails in about 5 s with `503` instead of hanging.
- [ ] `[A]` A remote app server connects only with TLS; plain connections are refused.

## Pitfalls

- **Everything through PgBouncer, including `LISTEN` and migrations** → lost notifications, leaked locks → direct URL for session-bound clients.
- **Default `query_wait_timeout` (120 s)** → requests hang for two minutes under load → 5 s and a `503`.
- **`auth_type = md5` or `trust` "to make it work"** → weak or no authentication → SCRAM secrets from `pg_authid`.
- **Pool size raised to 100 to fix waiting** → the database thrashes; the waiting was a slow query → fix the query.

## Related

`devops/postgres-ops.md` · `quality/performance/connection-pooling.md` · `devops/migrations-in-deploy.md` · `devops/scaling-out-multi-server.md` · `backend/data/advisory-locks.md` · `security/row-level-security-postgres.md`
