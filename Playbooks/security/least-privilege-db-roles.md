# Least-privilege database roles

- **Situation:** "the app connects as postgres", one password for everything, a pentest asks what an SQL injection could do, a BI tool or a client needs read access, the backup script runs as superuser, a new table returns "permission denied" after a migration, `SECURITY DEFINER` functions, separating the API, workers, migrations and reports.
- **Skip when:** a managed platform that gives the app only a scoped, non-owner role already (still apply the grants checks). RLS policies and the tenant setting: `security/row-level-security-postgres.md`; changing role passwords: `security/secret-rotation-runbook.md`.
- **Decision:** the app never connects as a superuser or a table owner: `app_owner` (no login) owns the schema, `app_migrator` runs DDL from CI only, `app_rw` holds exactly `SELECT, INSERT, UPDATE, DELETE` on the tables the app uses (insert-only where history is kept), `app_report` reads chosen columns, `app_backup` dumps; grants come from default privileges and a CI check compares them with a manifest. Role names are defaults when the project has none; no superuser or owner at runtime stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production database: app is not superuser or owner, no `CREATE`, `TRUNCATE` or DDL at runtime, timeouts per role |
| Standard | Real clients or a team: separate migrator, report and backup roles, default privileges, column grants on secrets, CI grants check |
| Advanced | Regulated data, many services or outside BI users: one role per service, `SECURITY DEFINER` reviews, connection limits and auditing of privileged roles |

## Rules

### Minimum — always, never cut

- The runtime role is `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` and owns nothing. An injection then cannot `DROP`, `ALTER`, `COPY … TO PROGRAM`, read server files or create functions.
- No `CREATE` on any schema for the runtime role, and `REVOKE ALL ON DATABASE … FROM PUBLIC` then `GRANT CONNECT` per role (on PG14 and older also `REVOKE CREATE ON SCHEMA public FROM PUBLIC`).
- Runtime grants are only `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences; never `TRUNCATE`, `REFERENCES` or `TRIGGER`.
- History tables (`AuditLogs`, `SecurityEvents`, ledgers) get `INSERT, SELECT` only (`backend/data/audit-log.md`).
- Per-login limits: `ALTER ROLE app_rw_a SET statement_timeout = '15s'` and `idle_in_transaction_session_timeout = '30s'` (same for `app_rw_b`). Settings on the `NOLOGIN` group `app_rw` never apply to its members.
- `pg_hba.conf` allows each login only from where it runs (`127.0.0.1` or the private network) with `scram-sha-256`; remote access goes through SSH, never an open 5432.
- Passwords are set outside migrations and never appear in a connection string in the repo (`security/secrets.md`).

### Standard — adds

- `ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public GRANT …` gives new tables and sequences their runtime grants automatically, so a migration never forgets them.
- Migrations run from CI or the deploy script as `app_migrator`, a member of `app_owner`: DDL runs after `SET ROLE app_owner`, so every object is owned by `app_owner`; data backfills run after `RESET ROLE`, as `app_migrator` with `BYPASSRLS`, because the owner under `FORCE` RLS would update 0 rows. Developers do not hold its password.
- `app_report` gets `SELECT` on views or chosen columns only; secret and sensitive columns (`PasswordHash`, `TokenHash`, `SecretValue`, encrypted ids) are never granted to it, and it runs `default_transaction_read_only = on` (a convenience the session can turn off; the real guard is that it holds no write grant).
- `app_backup` is `BYPASSRLS` with `pg_read_all_data` (PG14+) and no write rights; `pg_dump` refuses to dump tables with RLS for a role that cannot bypass it.
- Monitoring uses `pg_monitor`, never a superuser login.
- A CI test lists actual grants and role attributes (`information_schema.role_table_grants`, `pg_roles`) and fails on any difference from `infra/db-grants.json`.

### Advanced — adds

- One login per service (API, worker, webhook receiver) with only the tables it touches; a compromised worker cannot read user sessions.
- Every `SECURITY DEFINER` function sets `search_path = pg_catalog, public, pg_temp`, has `EXECUTE` revoked from `PUBLIC` (functions are executable by everyone by default) and granted to named roles, and is reviewed like an endpoint.
- `CONNECTION LIMIT` per login; logins of privileged roles (`app_migrator`, `app_backup`, superuser) are logged (`log_connections`) and alert outside the deploy and backup windows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| SQL injection runs `DROP TABLE "Orders"` or `COPY (…) TO PROGRAM 'curl …'` as the app | `permission denied` (not owner; `pg_execute_server_program` not granted); the attempt is logged as a database error and alerts |
| Migration adds `Invoices` and nobody wrote a `GRANT` | Default privileges give `app_rw` the four rights at creation; the CI grants check confirms it |
| A migration created by a developer's personal role owns a table | CI fails: the ownership check finds a table not owned by `app_owner`; fixed with `ALTER TABLE … OWNER TO app_owner` |
| BI user runs `SELECT * FROM "Users"` | `permission denied for table Users` because only chosen columns or a view are granted; the BI tool uses the `UsersReport` view |
| An in-app report endpoint queries as `app_report` | `app_report` is `NOBYPASSRLS`, so RLS still applies with the caller's `app.tenant_id`, and the query also filters by `TenantId`; tenant B asking for tenant A's report id gets `404` |
| App code tries `UPDATE "AuditLogs"` to "fix" a row | `permission denied`; corrections are new rows |
| Owner wants clients to write their own SQL reports | Runs as a dedicated read-only login on `security_invoker` views under RLS, `statement_timeout = '5s'`, query length capped at 10,000 characters, and a row cap; never `app_rw` or `app_report` |
| 100×: 300 app connections and a 40-minute BI query | Pool caps per login (`CONNECTION LIMIT`); `app_report` on the primary is killed at 120 s, so the long query runs on a read replica (`backend/reporting/read-replicas-warehouse.md`). A long read still holds a lock that makes a migration's `ALTER TABLE` wait and queue every app query behind it, so `app_migrator` has `lock_timeout = '5s'` and retries |
| Twice / parallel: two deploys run migrations at the same moment | The migration runner takes an advisory lock as `app_migrator`; the second waits or exits; grants are idempotent |
| Old database where the app has been the owner for years | Move in one maintenance step: create `app_owner`, `REASSIGN OWNED BY old_app TO app_owner`, grant `app_rw`, switch the app login; test on a restored copy first |

## Example — Standard, Postgres

```sql
CREATE ROLE app_owner NOLOGIN;
CREATE ROLE app_rw NOLOGIN NOBYPASSRLS;
CREATE ROLE app_rw_a LOGIN NOBYPASSRLS INHERIT IN ROLE app_rw CONNECTION LIMIT 60;
CREATE ROLE app_rw_b LOGIN NOBYPASSRLS INHERIT IN ROLE app_rw CONNECTION LIMIT 60;
CREATE ROLE app_migrator LOGIN BYPASSRLS IN ROLE app_owner CONNECTION LIMIT 2;
CREATE ROLE app_report LOGIN NOBYPASSRLS CONNECTION LIMIT 5;
CREATE ROLE app_backup LOGIN BYPASSRLS IN ROLE pg_read_all_data CONNECTION LIMIT 2;

REVOKE ALL ON DATABASE appdb FROM PUBLIC;
GRANT CONNECT ON DATABASE appdb TO app_rw, app_migrator, app_report, app_backup;
ALTER SCHEMA public OWNER TO app_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_rw, app_report;

ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_rw;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_rw;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

REVOKE UPDATE, DELETE ON "AuditLogs", "SecurityEvents" FROM app_rw;
GRANT SELECT ("Id", "TenantId", "Name", "CreatedAt") ON "Users" TO app_report;

ALTER ROLE app_rw_a SET statement_timeout = '15s';
ALTER ROLE app_rw_a SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE app_rw_b SET statement_timeout = '15s';
ALTER ROLE app_rw_b SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE app_migrator SET lock_timeout = '5s';
ALTER ROLE app_report SET statement_timeout = '120s';
ALTER ROLE app_report SET default_transaction_read_only = on;
```

```sql
SELECT grantee, table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND grantee IN ('app_rw', 'app_report')
GROUP BY grantee, table_name ORDER BY grantee, table_name;
```

Role settings (`ALTER ROLE … SET`) apply to the login that connects, so they go on `app_rw_a` and its rotation twin, not on the group. `app_migrator` runs `SET ROLE app_owner;` before DDL so new objects belong to the owner and the default privileges fire, and `RESET ROLE;` before any backfill. The CI job runs the grants query, the same shape over `information_schema.column_privileges` (column grants such as `app_report`'s do not appear in `role_table_grants`), and `SELECT rolname FROM pg_roles WHERE rolsuper OR rolbypassrls`, and compares the outputs with `infra/db-grants.json`. Column-level grants need a view or an explicit column list in queries: `SELECT *` by the report role fails by design.

Other stacks: managed Postgres (RDS, Cloud SQL, Neon, Supabase) gives a non-superuser admin role; create the same roles under it. Prisma and Laravel migrations run as the migrator with the same ownership rule.

## Verify

- [ ] `[M]` `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user` from the running app returns `false, false`.
- [ ] `[M]` As the app login, `CREATE TABLE x ()` and `DROP TABLE "Orders"` both fail with `permission denied`.
- [ ] `[M]` `UPDATE "AuditLogs"` as the app login fails.
- [ ] `[S]` A new table from a migration is usable by the app without a hand-written `GRANT`; the CI grants check passes.
- [ ] `[S]` `SELECT "PasswordHash" FROM "Users"` as `app_report` fails.
- [ ] `[A]` A login as `app_migrator` outside the deploy window raises an alert.

## Pitfalls

- **App connects as the owner "because migrations run on boot"** → RLS skipped, injection can drop tables → migrations in CI as the migrator.
- **`GRANT ALL ON ALL TABLES`** → `TRUNCATE` and `TRIGGER` included → the four rights only.
- **`SECURITY DEFINER` without `search_path`** → a caller's object shadows a built-in and runs as the owner → fixed `search_path` and revoked `PUBLIC` execute.
- **Default privileges set for the wrong creator role** → they never fire → `FOR ROLE app_owner`, and migrations `SET ROLE app_owner`.

## Related

`security/row-level-security-postgres.md` · `security/secret-rotation-runbook.md` · `backend/data/audit-log.md` · `devops/backups-restore.md` · `devops/postgres-ops.md` · `security/injection.md`
