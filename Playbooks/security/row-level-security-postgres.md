# Postgres Row-Level Security in practice

- **Situation:** turning on RLS for tenant tables, "RLS returns nothing" or "invalid input syntax for type uuid", policies for insert and update, views and functions that bypass RLS, migrations and background jobs under RLS, RLS making queries slow, a CI check that every tenant table has a policy.
- **Skip when:** one tenant per database, or a Minimum project with the explicit tenant filter only. The tenant model, `ForTenant` filter and why RLS is the second line: `backend/data/multi-tenancy.md`; branch or department scope: `backend/auth/scoped-access.md`.
- **Decision:** every tenant table has RLS `ENABLE`d and `FORCE`d with one policy whose `USING` and `WITH CHECK` both compare `"TenantId"` to `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)`; the app connects as a role that is neither owner nor `BYPASSRLS`, sets the tenant with a transaction-local `set_config` in every transaction, and keeps its explicit tenant filter anyway. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Not required; explicit tenant filter only (`backend/data/multi-tenancy.md`) |
| Standard | Real paying tenants: RLS on every tenant table, separate roles, CI check |
| Advanced | Regulated data or many developers: scope policies, policy tests per table, audit of `BYPASSRLS` use |

## Rules

### Minimum — always, never cut

- No RLS required; the explicit tenant filter on every `SELECT`, `UPDATE` and `DELETE` is the floor (`backend/data/multi-tenancy.md`). The rules below apply as soon as RLS is turned on at any level.

### Standard — adds

- Roles: `app_owner` owns tables and runs DDL; `app_migrator` (`BYPASSRLS`) runs migrations and backfills; `app_rw` (`NOBYPASSRLS`, not superuser, not owner) is the only role the API and workers use; `app_report` (`BYPASSRLS`, read-only) for cross-tenant reports only.
- Each tenant table: `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, one `FOR ALL` policy with both `USING` and `WITH CHECK`, so a row can neither be read nor written, nor moved, into another tenant.
- The setting is read as `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)`: missing → `NULL` → no rows, never a cast error. On a pooled connection a custom setting reverts to `''`, not `NULL`, after a transaction that set it.
- `set_config('app.tenant_id', $1, true)` (transaction-local) is the first statement of every transaction; requests and jobs run their queries inside that transaction. Session-level `SET` is forbidden.
- The tenant id passed to `set_config` comes from the session or the job payload, validated as a uuid; it is a parameter, never interpolated.
- Wrap the setting in a scalar subquery so Postgres evaluates it once per query, and keep `"TenantId"` the first column of every index used by tenant queries.
- Views over tenant tables are created `WITH (security_invoker = true)` (PG15+); otherwise they run as their owner and bypass RLS.
- No `SECURITY DEFINER` function touches tenant tables unless it filters by the setting itself and sets `search_path`.
- Unique keys on tenant tables include `"TenantId"` (`UNIQUE ("TenantId", "Slug")`); a global unique key leaks "already taken" across tenants because constraint checks ignore RLS.
- Every `UPDATE` and `DELETE` still carries the explicit tenant filter (`ForTenant`): RLS is the second line, not the first.
- CI fails when any table with a `TenantId` column lacks `relrowsecurity` and `relforcerowsecurity`, or has no policy.

### Advanced — adds

- Scope policies (`app.scope_ids`) beside the tenant policy, as `RESTRICTIVE` policies so both must pass.
- A test per tenant table: as `app_rw` with tenant A set, `SELECT`, `UPDATE` and `DELETE` of tenant B's row affect 0 rows, and inserting a row for B fails.
- Every use of `app_migrator` or `app_report` in production is logged with who ran it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Query runs before `set_config` in a transaction (forgotten helper) | Setting is `NULL` or `''` → `NULLIF` → no rows; inserts fail `WITH CHECK`; never another tenant's data, never a uuid cast error |
| Pooled connection reused after a transaction for tenant A | `set_config(…, true)` ended with A's transaction; the next request sees `''` until it sets its own |
| Cross-tenant: tenant A's session requests tenant B's project id | Explicit filter and RLS both exclude it → 0 rows → `404` |
| `UPDATE "Projects" SET "TenantId" = <B>` from tenant A's context | `WITH CHECK` fails (`42501`), the transaction rolls back, no row moves |
| Sign-up checks whether an email is taken across the platform | `Users` is the global identity table (unique email, no `TenantId`, no RLS) per `backend/data/multi-tenancy.md`; tenant tables such as `Customers` use `UNIQUE ("TenantId", "Email")` |
| Report view created without `security_invoker` | CI query on `pg_class.reloptions` flags it; until fixed, the view is not granted to `app_rw` |
| Migration backfills a new column across all tenants | Runs as `app_migrator` (`BYPASSRLS`); under `app_owner` with `FORCE` it would silently update 0 rows |
| Old rows: rows with `TenantId IS NULL` before RLS is enabled | Counted first; fixed or deleted in the migration; afterwards `NOT NULL` makes them impossible |
| A job processes events for many tenants | One transaction per tenant batch, each starting with `set_config` from the payload's `TenantId` |
| Data at 100×: 50M rows in `Orders`, 2,000 tenants | The policy's scalar subquery is an init plan; `EXPLAIN` shows an index scan on `("TenantId", "CreatedAt")`, not a per-row function call |
| Twice / parallel: 200 concurrent requests for different tenants through PgBouncer in transaction mode | Each transaction sets its own tenant; nothing leaks because nothing is session-level |
| New table added by a developer without RLS | The CI catalogue check fails the build with the table name |

## Example — Standard, Postgres + Bun + Drizzle

```sql
CREATE ROLE app_rw LOGIN NOBYPASSRLS;
CREATE ROLE app_migrator LOGIN BYPASSRLS;

ALTER TABLE "Projects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Projects" FORCE ROW LEVEL SECURITY;
CREATE POLICY "ProjectsTenant" ON "Projects" FOR ALL TO app_rw
  USING ("TenantId" = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid))
  WITH CHECK ("TenantId" = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));
GRANT SELECT, INSERT, UPDATE, DELETE ON "Projects" TO app_rw;

CREATE VIEW "ProjectSummaries" WITH (security_invoker = true) AS
  SELECT "Id", "TenantId", "Name" FROM "Projects" WHERE "IsDeleted" = false;
```

```sql
SELECT C.relname
FROM pg_class C
JOIN pg_attribute A ON A.attrelid = C.oid AND A.attname = 'TenantId' AND NOT A.attisdropped
WHERE C.relkind IN ('r', 'p') AND C.relnamespace = 'public'::regnamespace
  AND (NOT C.relrowsecurity OR NOT C.relforcerowsecurity
       OR NOT EXISTS (SELECT 1 FROM pg_policy P WHERE P.polrelid = C.oid));
```

```ts
export function InTenant<T>(TenantId: string, Fn: (Tx: TTx) => Promise<T>) {
  const Id = z.uuid().parse(TenantId)
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`select set_config('app.tenant_id', ${Id}, true)`)
    return Fn(Tx)
  })
}

export const GetProject = (TenantId: string, ProjectId: string) =>
  InTenant(TenantId, async (Tx) => {
    const [Row] = await Tx.select({ Id: Projects.Id, Name: Projects.Name }).from(Projects)
      .where(and(eq(Projects.TenantId, TenantId), eq(Projects.Id, ProjectId), eq(Projects.IsDeleted, false)))
    if (!Row) throw new AppError("NOT_FOUND", 404)
    return Row
  })
```

`InTenant` is the helper of `backend/data/multi-tenancy.md` (it also sets the tenant context); the uuid check here is the addition. The second query runs in CI against the migrated database and must return no rows. Passwords for the roles are set outside migrations (`security/secrets.md`).

Other stacks: Supabase uses the same policies with `(SELECT auth.uid())`; Prisma needs an extension or `$transaction` with `set_config` first, because its pooled queries otherwise run outside your transaction.

## Verify

- [ ] `[S]` As `app_rw` without `set_config`, `SELECT count(*) FROM "Projects"` returns 0 and does not error.
- [ ] `[S]` With the explicit filter removed from one query in a test, tenant B's rows are still invisible to tenant A.
- [ ] `[S]` The CI catalogue query returns no tables.
- [ ] `[S]` `EXPLAIN` of a tenant list query shows an index scan on a `TenantId`-leading index.
- [ ] `[A]` The per-table policy test passes for every tenant table.

## Pitfalls

- **App connects as the table owner or a superuser** → policies skipped → `app_rw` with `NOBYPASSRLS` and `FORCE`.
- **`current_setting('app.tenant_id')::uuid` without `NULLIF`** → `''` on a reused connection breaks every query → `NULLIF`, missing-ok.
- **Policy with `USING` only** → rows can be inserted or moved into another tenant → `WITH CHECK` too.
- **Global unique key on a tenant table** → "already exists" reveals other tenants' data → tenant in the key.

## Related

`backend/data/multi-tenancy.md` · `backend/auth/scoped-access.md` · `backend/data/migrations.md` · `devops/postgres-ops.md` · `security/idor-object-access.md`
