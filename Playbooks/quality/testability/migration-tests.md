# Migration tests

- **Situation:** "will this migration break production?", a migration that passed on an empty database and failed on real data, a unique index that failed because old rows were duplicated, the old release crashing after the new schema went in, a migration that locked the site, schema and migration files out of sync, testing a data fix before running it.
- **Skip when:** the database is not yet in production and has no data to keep (still run the empty-database and drift checks). How to write migrations: `backend/data/migrations.md` and `backend/data/large-table-migrations.md`; batched data fixes: `backend/data/data-backfills.md`.
- **Decision:** every migration is tested four ways before it ships: applied from empty in CI, applied on top of the previous release's schema holding old-shape rows (including rows that break the new rule) with assertions on the result, linted for locking statements, and checked against the previous release's code still running on the new schema; migrations on large tables are also rehearsed on a production-sized staging copy with the duration recorded. Migrations are forward-only; nothing is tested by running a down-migration. The project's migration tool and folder layout win where they already decide this.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any production database: from-empty apply, drift check, upgrade test for migrations that change or constrain existing data |
| Standard | Real users during deploys: lint in CI, old code on new schema, before/after data fixtures |
| Advanced | Large tables or strict uptime: rehearsal on a production-sized copy with timing and lock report |

## Rules

### Minimum — always, never cut

- CI builds the test template with `drizzle-kit migrate` from an empty database on the production Postgres major version (`quality/testability/integration-db.md`); a failing migration fails the build.
- Drift check: `drizzle-kit generate` in CI must produce no new file; schema code and committed SQL are the same thing.
- A migration that adds a unique key, a `NOT NULL`, a `CHECK` or a foreign key, or that rewrites data, ships with an upgrade test: the previous release's schema, old rows written in their old shape (duplicates, nulls, values the new rule rejects, two tenants), then the new migration, then assertions on every row.
- Before a constraining migration runs in production, a pre-check query counting the rows that would fail is run on staging's copy and reads `0`, or the migration handles them explicitly (dedupe, default, quarantine table).
- Upgrade and pre-check databases are test or staging databases only; the setup refuses a database name without `_test` or `_staging`.
- Migrations contain no secrets, role passwords or user accounts with known credentials; a grep in CI fails on `PASSWORD '` and on inserts into `Users`.

### Standard — adds

- `squawk` lints every new migration file in CI: index without `CONCURRENTLY`, `ADD COLUMN … NOT NULL` without a safe default, type changes, `ADD CONSTRAINT` without `NOT VALID`, renames and drops in the same release that stops using them.
- Every new migration starts with `SET lock_timeout` and `SET statement_timeout`; a test reads the new files and fails when either is missing.
- Old code on new schema: the previous release's integration tests (or at least its write paths) run against the newly migrated template; an insert that now fails on a new `NOT NULL` blocks the release (expand/contract, `devops/deploy-zero-downtime.md`).
- After migrations, the tenant catalogue checks run (`quality/testability/tenant-isolation-tests.md`): a new tenant table without RLS or without `TenantId` in its unique keys fails.
- A data migration that touches tenant rows asserts that tenants outside its predicate are byte-identical afterwards.

### Advanced — adds

- Rehearsal on staging restored from a production backup through the scrub step (`devops/staging-environment.md`): duration of each statement, locks held (`pg_locks` sampled each second) and replica lag recorded in the PR; any `ACCESS EXCLUSIVE` held longer than `lock_timeout` on a hot table blocks the release.
- A migration that leaves an `INVALID` index fails the post-migration check on `pg_index.indisvalid`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `CREATE UNIQUE INDEX ("TenantId", "Sku")` while old rows hold duplicate SKUs in one tenant | Upgrade test with duplicates fails until the migration dedupes or the pre-check reads 0 on staging |
| `ADD COLUMN "Phone" text NOT NULL` while the old release still inserts without it | Old-code test fails; the migration adds the column nullable and the `NOT NULL` ships two releases later |
| New `CHECK ("TotalMinor" >= 0)` and one historic order has `-100` | Added `NOT VALID`; the pre-check lists the row; `VALIDATE` runs only after it is fixed by a reviewed data fix |
| Migration file edited after it was applied somewhere | Drizzle never re-checks applied files (it compares the journal timestamp only), so CI fails on any modified or deleted `drizzle/*.sql` file (`--diff-filter=MD`; the journal JSON changes legitimately); a new migration is written instead |
| Same migration applied twice (deploy retried) | The migrator skips files older than the last applied timestamp; `CONCURRENTLY` steps run outside the migrator (it wraps all pending files in one transaction), use `IF NOT EXISTS` and drop an `INVALID` leftover first |
| Data migration normalises phones for one tenant | Tenant B's rows identical before and after; only rows matching the predicate change |
| Attacker-relevant: a migration seeds `admin@site.com` with password `123456` | CI grep fails; accounts come from the seed or invite flow, never migrations |
| Data at 100×: `Orders` has 50M rows | Rehearsal shows each statement's duration; table rewrites are replaced by online forms; the batched backfill runs as a job, not inside the deploy |
| Twice / parallel: two deploys start migrating together | The deploy lock (`flock`) makes the second exit; the test of the deploy script covers it |
| Migration fails half-way in production | Transactional steps rolled back; old release keeps serving; no down-migration is attempted |

## Example — Standard, Bun + Drizzle + GitHub Actions

```yaml
- name: Drift and lint
  run: |
    bunx drizzle-kit generate
    test -z "$(git status --porcelain drizzle)"
    test -z "$(git diff --name-only --diff-filter=MD origin/main...HEAD -- 'drizzle/*.sql')"
    New=$(git diff --name-only --diff-filter=A origin/main...HEAD -- 'drizzle/*.sql')
    if [ -n "$New" ]; then bunx squawk $New; fi
    if grep -nE "PASSWORD '|INSERT INTO \"Users\"" drizzle/*.sql; then exit 1; fi
- name: Upgrade from the previous release
  env:
    DATABASE_URL: postgres://postgres:${{ secrets.CI_DB_PASSWORD }}@localhost:5432/app_upgrade_test
  run: |
    createdb -h localhost -U postgres app_upgrade_test
    git worktree add ../base origin/main
    (cd ../base && bun install --frozen-lockfile && bunx drizzle-kit migrate)
    New=$(git diff --name-only --diff-filter=A origin/main...HEAD -- 'drizzle/*.sql')
    for M in $New; do
      B="Test/Migrations/$(basename "$M" .sql).before.sql"
      if [ -f "$B" ]; then psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$B"; fi
    done
    bunx drizzle-kit migrate
    for M in $New; do
      T="Test/Migrations/$(basename "$M" .sql).after.test.ts"
      if [ -f "$T" ]; then bun test "./$T"; fi
    done
```

```ts
test("SKU unique per tenant: duplicates were merged, other tenant untouched", async () => {
  const Rows = await db.select({ TenantId: Products.TenantId, Sku: Products.Sku, Stock: Products.Stock }).from(Products)
    .where(inArray(Products.TenantId, [TENANT_A, TENANT_B])).orderBy(Products.TenantId, Products.Sku)
  expect(Rows).toEqual([
    { TenantId: TENANT_A, Sku: "SKU-1", Stock: 7 },
    { TenantId: TENANT_B, Sku: "SKU-1", Stock: 2 },
  ])
})
```

`squawk` comes from the `squawk-cli` dev dependency, so `bunx` runs the local binary. `drizzle-kit migrate` applies every pending file in one transaction (drizzle-orm 0.45; re-check on v1), so a `CREATE INDEX CONCURRENTLY` fails inside it: such steps live in a separate script run after `migrate` (`backend/data/migrations.md`), and the upgrade job runs that script too. The `.before.sql` file inserts rows in the previous schema's shape (here two `SKU-1` rows with stock 3 and 4 for `TENANT_A`, one for `TENANT_B`); `TENANT_A` and `TENANT_B` are fixed UUIDs shared with it (A sorts first), and the after-tests connect to `DATABASE_URL` directly instead of a per-file template database. Fixtures are named after their migration file (`0042_sku_unique.before.sql`, `0042_sku_unique.after.test.ts`) and run only while that migration is new in the PR, because after merge the base schema already has it. The pre-check for production is the same `GROUP BY "TenantId", "Sku" HAVING count(*) > 1` run on staging.

Other stacks: Laravel `php artisan migrate --pretend` plus the same upgrade job; Rails `strong_migrations`; Prisma `prisma migrate diff --exit-code` for drift; Flyway/Liquibase validate checksums the same way.

## Verify

- [ ] `[M]` Changing a schema file without generating a migration fails the drift step.
- [ ] `[M]` A constraining migration has a `.before.sql` with violating rows and a passing upgrade test.
- [ ] `[S]` `squawk` flags a plain `CREATE INDEX` on an existing table in a test branch.
- [ ] `[S]` The previous release's write tests pass on the new schema.
- [ ] `[A]` The rehearsal report lists duration and lock time per statement, all within limits.

## Pitfalls

- **Testing migrations only on an empty database** → duplicates and nulls in real data fail the deploy → old-shape rows in the upgrade test.
- **Down-migrations as the safety net** → data written in the new shape is lost → forward fixes, tested upgrade path.
- **`drizzle-kit push` in tests** → schema in tests differs from what migrations produce → `migrate` everywhere.
- **Rehearsing on a 1% sample** → lock times look harmless → production-sized copy.

## Related

`backend/data/migrations.md` · `backend/data/large-table-migrations.md` · `backend/data/data-backfills.md` · `quality/testability/integration-db.md` · `devops/deploy-zero-downtime.md` · `devops/staging-environment.md` · `security/row-level-security-postgres.md`
