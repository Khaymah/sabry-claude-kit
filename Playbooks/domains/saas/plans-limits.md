# Plan limits and entitlements

- **Situation:** "the Basic plan allows 3 branches and 1,000 products", limits per plan, a tenant hitting a limit, upgrade prompts, "downgrade but they already have 10 users", custom limits for one enterprise client.
- **Skip when:** every tenant gets the same unlimited product; or limits are only billing (usage charged afterwards with no cap, `domains/saas/usage-metering.md`).
- **Decision:** limits live in data (`PlanLimits` per plan, `TenantLimitOverrides` per tenant), resolved by one `Entitlements(TenantId)` function; every create that consumes a limited resource checks and takes it in one atomic statement on a per-tenant counter or under a lock, at write time on the server; a downgrade never deletes data, it puts the tenant "over limit" (existing rows readable, new creates blocked) until usage drops. Limit names and codes below are defaults when the project has none; the owner's plans and existing code win. Tenant filter, atomic check-and-take and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two or three plans with a few count limits (users, branches, products) |
| Standard | Feature gates plus count limits, upgrades and downgrades, per-tenant overrides, usage shown to the tenant |
| Advanced | Usage-based limits per period, soft limits with overage billing, many limits checked on hot paths |

## Rules

### Minimum — always, never cut

- Limits are enforced on the server at write time; the UI hiding a button is a convenience, never the guard.
- `PlanLimits(PlanId, Key, Value)` with `Value` as an integer and `NULL` meaning unlimited; keys are a closed list in code (`MaxBranches`, `MaxProducts`, `MaxStorageMb`, `MaxInvoicesPerMonth`). Users are seats: how they are counted and the `409 NO_SEATS` code belong to `domains/saas/seats-licensing.md`.
- The check and the create are atomic: a conditional increment `UPDATE "TenantUsage" SET "Used" = "Used" + 1 WHERE "TenantId" = $1 AND "Key" = $2 AND ("Limit" IS NULL OR "Used" < "Limit") RETURNING`, or `SELECT … FOR UPDATE` on the tenant's usage row before counting (`backend/data/concurrency.md`). Never `COUNT(*)` then `INSERT` without a lock.
- Over the limit → `402 PLAN_LIMIT_REACHED` with `{ Key, Limit, Used }` so the UI can offer an upgrade; the project's existing status for a business-rule refusal wins. `backend/reliability/quotas-soft-limits.md` uses the same code and status.
- Deleting a resource gives the unit back in the same transaction; a soft delete counts as freed only if the owner says deleted rows do not count.

### Standard — adds

- `Entitlements(TenantId)` = plan limits, then overrides, then add-ons; cached per tenant with invalidation on plan change (`backend/reliability/caching.md`), never cached across tenants.
- Feature gates (`Feature.Reports`, `Feature.Api`) are boolean entitlements checked by middleware on the route; see `domains/saas/feature-flags.md` for rollout flags, which are a separate concern.
- `TenantUsage(TenantId, Key, Used, Limit)` is the counter (`Limit` `NULL` = unlimited, copied from `Entitlements`); a nightly job recounts from source tables and alerts on drift, correcting it only through the same locked path.
- Downgrade is allowed with usage above the new limits: the tenant becomes `OverLimit` for those keys, creates for those keys are blocked, reads, edits and deletes keep working, and the UI lists what to remove. Nothing is deleted or disabled automatically unless the owner chose that.
- Warnings at 80%/100%, burst above a monthly limit and storage reserved at upload start sit on top of this counter and are owned by `backend/reliability/quotas-soft-limits.md`; this file does not repeat them.
- Upgrade takes effect immediately after payment confirmation (`domains/billing/proration.md`); the counter's limit is refreshed in the same transaction as the plan change.
- Bulk operations (imports, duplicate, API batch) check the whole batch against remaining quota before writing: 50 rows with 30 left → reject the batch with the numbers, or apply the first 30 only if the owner prefers partial.
- Usage is visible to tenant admins ("7 of 10 users"), read from the counter.

### Advanced — adds

- Periodic limits (`MaxInvoicesPerMonth`) use the same counter with a `PeriodKey` column (`2026-11`, the month in the tenant zone; `all` for stock limits), unique on `(TenantId, Key, PeriodKey)`.
- Going over a limit by a margin, and billing the overage, follows `backend/reliability/quotas-soft-limits.md` and `domains/saas/usage-metering.md`.
- Plan definitions versioned; tenants grandfathered on an old version keep its limits.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Limit 10 branches, 9 used, two admins add a branch at the same second | Conditional increment lets one through; the other gets `402 PLAN_LIMIT_REACHED` with `Used: 10` |
| Downgrade from 10 to 3 branches with 8 in use | Downgrade succeeds; tenant `OverLimit` on `MaxBranches`; all 8 stay readable and editable; new branches blocked until 3 or fewer |
| Import of 500 products with 200 left | Whole import refused before writing, with remaining count, or 200 applied if the owner chose partial |
| Override for one tenant set to unlimited (`NULL`) | Check passes regardless of plan; usage still counted |
| Limit lowered on the plan for everyone | Existing tenants above it become `OverLimit`; nothing deleted; announced before |
| Resource deleted and restored from trash | Restore takes a unit again; refused if at the limit |
| Counter drifted (crash between create and increment in old code) | Nightly recount fixes it under the lock; drift is logged |
| Old tenants created before limits existed | Migration computes `TenantUsage` from source tables; tenants already over limit become `OverLimit`, not blocked from reading |
| Data at 100×: 50k tenants, limit check on every product create | One indexed row update per create on `(TenantId, Key)`; no `COUNT(*)` on a growing table |
| A bulk import sends a batch count of `-100` or `0` to free quota | `400 VALIDATION_FAILED`; `TakeUnit` accepts only integers 1–10,000, so the counter never moves backwards from client input |
| Twice / parallel: a client retries a create that timed out | The create's idempotency (natural key or `Idempotency-Key`) returns the first result; the counter is incremented once because it is in the same transaction |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function TakeUnit(Tx: TTx, TenantId: string, Key: TLimitKey, Count = 1) {
  if (!Number.isInteger(Count) || Count < 1 || Count > 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Count", Code: "out_of_range" }])
  const Rows = await Tx.execute<{ Used: number; Limit: number | null }>(sql`
    UPDATE "TenantUsage" SET "Used" = "Used" + ${Count}
    WHERE "TenantId" = ${TenantId} AND "Key" = ${Key}
      AND ("Limit" IS NULL OR "Used" + ${Count} <= "Limit")
    RETURNING "Used", "Limit"`)
  if (Rows.length) return
  const [Usage] = await Tx.select().from(TenantUsage).where(and(eq(TenantUsage.TenantId, TenantId), eq(TenantUsage.Key, Key)))
  throw new AppError("PLAN_LIMIT_REACHED", 402, { Key, Limit: Usage?.Limit ?? 0, Used: Usage?.Used ?? 0 })
}

export const ReleaseUnit = (Tx: TTx, TenantId: string, Key: TLimitKey, Count = 1) =>
  Tx.execute(sql`UPDATE "TenantUsage" SET "Used" = GREATEST("Used" - ${Count}, 0) WHERE "TenantId" = ${TenantId} AND "Key" = ${Key}`)

app.post("/branches", async (C) => {
  const Body = CreateBranchSchema.parse(await C.req.json())
  const TenantId = CurrentTenantId()
  const Branch = await db.transaction(async (Tx) => {
    await TakeUnit(Tx, TenantId, "MaxBranches")
    const [Row] = await Tx.insert(Branches).values({ ...Body, TenantId }).returning()
    return Row
  })
  return C.json(Branch, 201)
})
```

`TenantUsage.Limit` is refreshed from `Entitlements` whenever the plan or an override changes, in the same transaction.

## Verify

- [ ] `[M]` 20 parallel creates with 5 units left produce exactly 5 rows.
- [ ] `[M]` Calling the API directly past the limit is refused, not only the UI.
- [ ] `[S]` Downgrade over limit keeps every row readable and editable; only creates are refused.
- [ ] `[S]` Nightly recount equals the counter after a test with creates, deletes and restores.
- [ ] `[A]` A monthly limit resets at the tenant's local month start.

## Pitfalls

- **Limits hard-coded in `if (plan === "basic")`** → every pricing change is a deploy → limits as data.
- **Count then insert** → over-limit under parallel requests → conditional increment.
- **Deleting data on downgrade** → irreversible loss and angry customers → over-limit state.

## Related

`backend/reliability/quotas-soft-limits.md` · `domains/billing/subscriptions.md` · `domains/billing/proration.md` · `domains/saas/seats-licensing.md` · `domains/saas/feature-flags.md` · `backend/data/concurrency.md` · `backend/data/multi-tenancy.md`
