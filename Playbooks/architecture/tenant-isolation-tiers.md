# Tenant isolation tiers

- **Situation:** an enterprise or bank client wants "our own database", a tender requires a dedicated instance, an "Enterprise: dedicated" price tier, one big tenant slowing everyone (noisy neighbour), "schema per tenant or shared tables?", restoring one client's data without touching others.
- **Skip when:** no client has asked and paid for isolation and no regulator requires it: shared tables with `TenantId` and RLS (`backend/data/multi-tenancy.md`). A required jurisdiction: `architecture/data-residency-multi-region.md`.
- **Decision:** pooled (shared schema, `TenantId`, RLS) is the default and the only tier built until a signed contract pays for another. The next tier is a dedicated Postgres database with the same schema, the same `TenantId` column and the same RLS, chosen per tenant from a `TenantPlacements` directory in the control database; schema-per-tenant is not used. A fully separate deployment is a cell. Code is identical across tiers: only the connection differs. Tier names and limits are defaults; the tenant filter, RLS and session-derived tenant are absolute in every tier.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Pooled only; per-tenant limits for noisy neighbours |
| Standard | One or more paid dedicated databases: placements directory, per-database pools, migrations on every database |
| Advanced | Many dedicated databases, tenant moves between tiers, per-tenant keys, cells |

## Rules

### Minimum — always, never cut

- One codebase and one schema version for every tier; no code branch per tenant or per tier.
- Dedicated databases keep `TenantId` on every row and the same RLS policies, so a misrouted query still returns nothing and moving a tenant is a copy.
- The tenant comes from the session's membership; the database is then looked up from `TenantPlacements`. No header, subdomain or body field picks a database directly.
- Global data (users, memberships, tenants, plans, placements, billing) stays in the control database; tenant tables reference `UserId` without a cross-database foreign key.
- Noisy neighbours are handled first by per-tenant rate limits and quotas (`backend/reliability/quotas-soft-limits.md`), not by isolation.

### Standard — adds

- One migration runner applies each migration to the control database and every dedicated database, records the version per database, and stops the rollout on the first failure; code stays expand/contract compatible with both versions during it (`backend/data/migrations.md`).
- One small pool per dedicated database (default `max: 5`, idle connections closed); past ~20 databases, PgBouncer in transaction mode in front of them.
- Connection strings for dedicated databases are encrypted settings (`Databases.<Key>.Url`), never in code or plain env files.
- Backups and point-in-time recovery per dedicated database; the restore drill covers one of them (`devops/backups-restore.md`).
- Owner-level reports read each database in a job into the warehouse; no live query joins across databases.

### Advanced — adds

- Moving a tenant between tiers: export by `TenantId`, writes paused for that tenant, import, verify counts and money sums, flip the placement with a conditional update, keep the source read-only for 7 days (default), then purge.
- Per-tenant encryption keys for dedicated tenants (`security/encryption-at-rest-key-rotation.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Prospect wants a dedicated database for a two-week trial | Trial runs pooled; the dedicated tier starts after the contract is signed |
| Proposal: schema per tenant for 3,000 tenants | Rejected: 3,000 migrations per change, catalog bloat, a pool per schema; pooled with RLS |
| Migration fails on 1 of 12 dedicated databases | Rollout stops; the release that needs the new schema is not deployed; the expanded schema keeps the old code working everywhere |
| Request arrives while the tenant is being moved | Writes answer `503 TENANT_MIGRATING` with `Retry-After`; reads go to the source until the flip |
| Attacker: `X-Tenant-Id` header or subdomain names a dedicated tenant | Ignored as a scope: the session's membership decides; a foreign tenant's resource id → `404` |
| 40 dedicated databases × 10 connections × 4 instances = 1,600 connections | Per-database pool `max: 5`, idle close after 60 s, PgBouncer once the sum nears `max_connections` |
| Restore one dedicated tenant to yesterday 14:00 | Point-in-time restore of that database only; other tenants untouched |
| Restore one pooled tenant | Restore to a side database, copy that tenant's rows back by `TenantId` with a rehearsed script; never roll back the shared database |
| Old rows: tenants created before `TenantPlacements` existed | Backfilled as `Pooled`; a missing placement row falls back to pooled and alerts |
| Data at 100×: one pooled tenant grows to 40% of all rows | Per-tenant limits first; indexes lead with `TenantId`; moving to a dedicated database is offered as a paid tier, not done silently |
| Twice / parallel: two move jobs start for the same tenant | Advisory lock per tenant; the placement update `WHERE "DatabaseKey" = $Source` succeeds once, the second finds nothing to flip |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const TenantPlacements = pgTable("TenantPlacements", {
  TenantId: uuid("TenantId").primaryKey().references(() => Tenants.Id),
  DatabaseKey: text("DatabaseKey").notNull().default("Pooled"),
  Status: text("Status").notNull().default("Active"),
  UpdatedAt: timestamp("UpdatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [check("TenantPlacementsStatus", sql`${T.Status} IN ('Active', 'Moving')`)])

const Pools = new Map<string, TDb>([["Pooled", db]])
const Placements = new LRUCache<string, { DatabaseKey: string; Status: string }>({ max: 50_000, ttl: 30_000 })

function DbForKey(Key: string): TDb {
  const Existing = Pools.get(Key)
  if (Existing) return Existing
  const Created = drizzle(postgres(GetSetting(`Databases.${Key}.Url`), { max: 5, idle_timeout: 60 }))
  Pools.set(Key, Created)
  return Created
}

export async function InTenantDb<R>(TenantId: string, Write: boolean, Work: (Tx: TTx) => Promise<R>) {
  let Placement = Placements.get(TenantId)
  if (!Placement) {
    const [Row] = await db.select({ DatabaseKey: TenantPlacements.DatabaseKey, Status: TenantPlacements.Status })
      .from(TenantPlacements).where(eq(TenantPlacements.TenantId, TenantId))
    if (!Row) Logger.warn({ TenantId }, "tenant placement missing, using pooled")
    Placement = Row ?? { DatabaseKey: "Pooled", Status: "Active" }
    Placements.set(TenantId, Placement)
  }
  if (Write && Placement.Status === "Moving") throw new AppError("TENANT_MIGRATING", 503, { RetryAfterSeconds: 60 })
  return DbForKey(Placement.DatabaseKey).transaction(async (Tx) => {
    await Tx.execute(sql`select set_config('app.tenant_id', ${TenantId}, true)`)
    return Work(Tx)
  })
}
```

`TenantId` here is the session's tenant, never a request field. The error middleware must copy `RetryAfterSeconds` into the `Retry-After` header (`backend/api/error-format.md`: every `503` carries it). A move sets `Status = 'Moving'` and notifies instances to drop the cached placement before copying.

Other stacks: Laravel or .NET resolve the connection per tenant in middleware from the same directory; the rules do not change.

## Verify

- [ ] `[M]` `grep -rn "DatabaseKey\|Databases\." Src/` shows the directory and `DbForKey` only; no request field reaches them.
- [ ] `[M]` Every tenant table in a dedicated database has `TenantId` and RLS enabled and forced.
- [ ] `[S]` The migration runner reports the same version for the control and every dedicated database after a release.
- [ ] `[S]` Sum of pool maxima across instances stays below `max_connections` (or PgBouncer is in place).
- [ ] `[A]` A rehearsed move ends with equal counts and money sums and one placement flip.

## Pitfalls

- **Schema per tenant** → migrations and connections multiply with every signup → pooled, then dedicated databases for paying tenants.
- **Dropping `TenantId` in dedicated databases "because it is theirs"** → moves become rewrites, misrouting leaks → same schema everywhere.
- **Choosing the database from a header or subdomain** → any user reaches another tenant's database → session, then directory.
- **Per-tier code branches** → features drift between tiers → only the connection differs.

## Related

`backend/data/multi-tenancy.md` · `security/row-level-security-postgres.md` · `architecture/data-residency-multi-region.md` · `quality/performance/connection-pooling.md` · `backend/data/migrations.md` · `devops/backups-restore.md`
