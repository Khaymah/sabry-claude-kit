# Tenant fairness (noisy neighbour)

- **Situation:** one client's 200,000-row import or campaign makes everyone else's emails and exports wait, "the system is slow for all clients when company X runs its month-end", one tenant's heavy report eats the database, a big tenant hammering the API, "small clients complain whenever the big one is busy".
- **Skip when:** single-tenant deployments, or every tenant runs on its own database and workers. Per-user abuse limits: `backend/reliability/rate-limit.md`; plan quotas and monthly usage: `backend/reliability/quotas-soft-limits.md`; global overload: `quality/reliability/backpressure.md`.
- **Decision:** no tenant can hold more than its share of any shared resource: API requests are limited per tenant as well as per user, bulk work is never pushed into a shared queue all at once but stored as `WorkItems` and fed to the queue by a dispatcher that gives each tenant at most `PerTenant` items in flight, least recently served tenant first, and every statement runs under a role-level `statement_timeout`. Caps and names are defaults when the project has none; the owner's plan weights and the project's existing limiter win. Tenant-scoped claims and bounded per-tenant in-flight work are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Shared database and workers, a few tenants: per-tenant API limit, chunked bulk work, statement timeouts |
| Standard | Tens of tenants or more with bulk features (imports, campaigns, exports): fair dispatcher, per-tenant wait metrics |
| Advanced | A few tenants far larger than the rest: plan-weighted shares, dedicated workers or database for the largest |

## Rules

### Minimum — always, never cut

- API limits have a per-tenant bucket next to the per-user one (default 20 requests/s sustained, burst 100; `429 RATE_LIMITED` with `Retry-After`, as `backend/reliability/rate-limit.md`), so 50 users of one client cannot take the whole server.
- Bulk features (import, campaign, bulk edit, re-index) never call `Boss.insert` with every item of a tenant: items go to a table, the queue sees only what the dispatcher releases.
- Open long operations are capped per tenant and type (`backend/api/long-running-operations.md`, default 3), checked under the per-tenant advisory lock.
- The application's database role has `statement_timeout` (default 15 s, `ALTER ROLE app SET statement_timeout = '15s'`); report and export jobs use their own role or `SET LOCAL` with a larger limit, and their queries carry the tenant filter on an index that starts with `TenantId`.
- A tenant's work is always claimed with its `TenantId` in the `WHERE`; a dispatcher bug can delay a tenant, never run one tenant's item under another's id.

### Standard — adds

- `WorkItems(Id, TenantId, Queue, Priority, Status, Payload, CreatedAt)` with `Status` `Pending → Queued → Running → Done | Failed`, and `TenantQueues(TenantId, Queue, LastServedAt)` upserted when a tenant adds work.
- The dispatcher runs every 2 s on one runner (`backend/reliability/single-runner-leader.md` or a `singleton` queue schedule): it takes up to 200 tenants with pending work ordered by `LastServedAt`, claims up to `PerTenant - InFlight` items each (`FOR UPDATE SKIP LOCKED`), marks them `Queued`, sends them after commit, and stamps `LastServedAt`.
- Handlers claim `Queued → Running` with a conditional update and finish `Done`/`Failed`, which frees the tenant's slot; a sweeper returns `Queued` items older than 5 minutes to `Pending`.
- Metrics per tenant: queue wait p95 and share of worker seconds; alert when one tenant takes over 50% for 15 minutes while others wait.

### Advanced — adds

- `PerTenant` comes from the plan (`domains/saas/plans-limits.md`): a bigger plan buys a bigger share, never all of it.
- The largest tenants get their own queue and worker process, or their own database, chosen by measured load, not by name.
- Heavy reads (reports, exports) for every tenant run on a replica (`backend/reporting/read-replicas-warehouse.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tenant A starts a 200,000-email campaign; tenant B sends one password-reset email a second later | B's email is a separate interactive job, and A's campaign holds at most 20 items in the shared queue; B's email starts within one dispatch tick, not after A's 200,000 |
| 100 small tenants each add 10 items while A has 200,000 pending | New tenants (`LastServedAt` NULL) come first and each tick claims up to 500 items: 50 small tenants in the first tick, the other 50 in the second (4 s); A keeps its 20 in flight |
| A's month-end report runs a 90-second query on the primary | Cancelled at 15 s on the app role (`57014`) → job fails with `REPORT_TOO_SLOW`, moved to the report role on the replica; other tenants' requests unaffected |
| 50 users of one tenant export at the same time | Per-tenant cap: 3 open exports, the rest `429 OPERATIONS_LIMIT` with `Retry-After`; other tenants still get their own 3 |
| Attacker in tenant A adds `WorkItems` with tenant B's id through an import body | `TenantId` is set from the session on insert, never from the body; the dispatcher claims by the stored `TenantId`, so B is never charged or touched |
| Dispatcher crashes after marking items `Queued`, before sending them | The sweeper returns them to `Pending` after 5 minutes; handlers claim `Queued → Running`, so a later duplicate send is a no-op |
| Tenant deleted or suspended with pending items | Suspension deletes its `TenantQueues` rows (items stay `Pending`), so the dispatcher never reaches them; reactivation re-inserts them; offboarding (`domains/saas/tenant-offboarding.md`) deletes the items |
| Data at 100×: 10,000 tenants, 20M pending items, 5 workers | Dispatch reads `TenantQueues` by index `("Queue", "LastServedAt" NULLS FIRST)`, skips tenants already at `PerTenant`, and claims through `("TenantId", "Queue", "Status", "Priority" DESC, "Id")` (matches the `ORDER BY`, no sort): at most 500 rows per tick; `Done` items purged in batches |
| Twice / parallel: two dispatchers run at once (deploy overlap) | `FOR UPDATE SKIP LOCKED` gives each item to one of them; at worst a tenant briefly has up to 2× `PerTenant` in flight, never a duplicate item |

## Example — Standard, Bun + Drizzle + pg-boss

```ts
export async function DispatchFair(Queue: string, PerTenant = 20, MaxItems = 500) {
  const Claimed = await db.transaction((Tx) => Tx.execute<{ Id: string; TenantId: string }>(sql`
    WITH Due AS (
      SELECT Q."TenantId", ${PerTenant} - F."InFlight" AS "Free"
      FROM "TenantQueues" Q
      CROSS JOIN LATERAL (SELECT count(*)::int AS "InFlight" FROM "WorkItems" A
        WHERE A."TenantId" = Q."TenantId" AND A."Queue" = Q."Queue" AND A."Status" IN ('Queued', 'Running')) F
      WHERE Q."Queue" = ${Queue} AND F."InFlight" < ${PerTenant}
        AND EXISTS (SELECT 1 FROM "WorkItems" P WHERE P."TenantId" = Q."TenantId" AND P."Queue" = Q."Queue" AND P."Status" = 'Pending')
      ORDER BY Q."LastServedAt" NULLS FIRST
      LIMIT 200
    ),
    Claim AS (
      SELECT W."Id" FROM Due D
      CROSS JOIN LATERAL (
        SELECT "Id" FROM "WorkItems"
        WHERE "TenantId" = D."TenantId" AND "Queue" = ${Queue} AND "Status" = 'Pending'
        ORDER BY "Priority" DESC, "Id"
        LIMIT D."Free"
        FOR UPDATE SKIP LOCKED
      ) W
      LIMIT ${MaxItems}
    ),
    Marked AS (
      UPDATE "WorkItems" W SET "Status" = 'Queued' FROM Claim C
      WHERE W."Id" = C."Id" RETURNING W."Id", W."TenantId"
    ),
    Served AS (
      UPDATE "TenantQueues" Q SET "LastServedAt" = now()
      WHERE Q."Queue" = ${Queue} AND Q."TenantId" IN (SELECT "TenantId" FROM Marked)
    )
    SELECT "Id", "TenantId" FROM Marked`))
  if (Claimed.length) await Boss.insert(Queue, Claimed.map((R) => ({ data: { WorkItemId: R.Id, TenantId: R.TenantId } })))
  return Claimed.length
}
```

The in-flight count per tenant is bounded by `PerTenant`, so the lateral `count(*)` reads about 20 index entries. Tenants already at their cap are filtered out before the `LIMIT 200`: ordering by `LastServedAt` alone let 200 saturated tenants (never stamped, so always first) fill the window and claim nothing (reproduced on PG16; this version claimed 500 items from 25 tenants). `Boss.insert` runs after commit: a job that started before commit would find no `Queued` row. The handler starts with `UPDATE "WorkItems" SET "Status" = 'Running' WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" = 'Queued' RETURNING` and exits when nothing comes back.

Other stacks: BullMQ Pro groups (per-group concurrency and round robin) where the project already pays for it; Laravel `RateLimited` job middleware keyed by tenant for the simple per-tenant cap.

## Verify

- [ ] `[M]` Load test: tenant A sends 100 requests/s; tenant B's p95 stays within 20% of its idle value and A gets `429`s.
- [ ] `[M]` `SHOW statement_timeout` as the app role returns the configured value.
- [ ] `[S]` Enqueue 50,000 items for A, then 10 for B: B's items finish within two dispatch ticks.
- [ ] `[S]` Kill the dispatcher between claim and send: items are back to `Pending` within 5 minutes and run once.
- [ ] `[A]` The share-of-worker-time dashboard shows no tenant above 50% while others have waiting items.

## Pitfalls

- **One `Boss.insert` of every campaign recipient** → FIFO puts every other tenant behind it for hours → `WorkItems` and the fair dispatcher.
- **Per-user limits only** → a tenant with 200 staff accounts gets 200 times the share → per-tenant bucket too.
- **Priority by plan alone** → small tenants starve whenever a big one is busy → least-recently-served order with a share cap.

## Related

`backend/reliability/job-priorities.md` · `backend/reliability/rate-limit.md` · `quality/reliability/backpressure.md` · `backend/reliability/background-jobs.md` · `backend/api/long-running-operations.md` · `domains/saas/plans-limits.md`
