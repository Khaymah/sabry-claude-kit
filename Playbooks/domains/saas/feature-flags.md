# Feature flags per tenant

- **Situation:** "turn this feature on for one client only", beta for some tenants, gradual rollout to 10% then 100%, features per plan, a kill switch, "remove the old flags".
- **Skip when:** a managed flag service (LaunchDarkly, Unleash, GrowthBook) is already in the project; use it with the rules below on keys and cleanup. Permanent plan features are entitlements (`domains/saas/plans-limits.md`).
- **Decision:** flags are rows evaluated on the server by one `IsEnabled(Flag, Context)` function in a fixed order (kill switch, tenant override, plan, percentage rollout by a stable hash of `TenantId`, default); the result is cached per tenant for a short time and every flag has an owner and a removal date. Flag names and defaults below apply when the project has none; the owner's rules and existing code win. Server-side checks, tenant isolation and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A handful of on/off switches and per-tenant overrides set by staff |
| Standard | Percentage rollouts, plan-based features, admin UI, audit, cleanup routine |
| Advanced | Per-user targeting inside tenants, experiments with metrics, flags read by mobile clients and other services |

## Rules

### Minimum — always, never cut

- The server decides; a flag hidden in the UI must also be checked on every route and job that the feature uses. A disabled feature's endpoint returns `404` (or `403 FEATURE_DISABLED`, per the project).
- `FeatureFlags(Key, Description, Owner, DefaultOn, RolloutBps, KillSwitch, RemoveBy date, UpdatedAt)` (`UpdatedAt` set on every rollout change; `quality/maintainability/flag-cleanup.md` reads it) and `TenantFlagOverrides(TenantId, Key, Enabled)` unique `(TenantId, Key)` plus an index on `(Key)` for the per-flag override count; keys are constants in code, an unknown key evaluates to off and is logged.
- Overrides are scoped by tenant; one tenant's override never affects another; the tenant id comes from the session, never from a header the client sets.
- Only staff with `Flags.Manage` change flags, through the admin console (`domains/saas/admin-console.md`), with an audit row (`backend/data/audit-log.md`).

### Standard — adds

- Evaluation order: `KillSwitch` → off for all; tenant override; plan entitlement if the flag is tied to a plan; percentage rollout; `DefaultOn`.
- Percentage rollout uses `hash(FlagKey + TenantId) mod 10000 < RolloutBps`, so a tenant stays in or out as the percentage grows and different flags pick different tenants. Never `Math.random()` per request.
- Evaluation result cached per `(TenantId, FlagKey)` for a short TTL (default 30 s); every flag change, and the kill switch above all, clears the cache on every instance at write time (pub/sub or `NOTIFY`), so it does not wait for the TTL.
- A request evaluates each flag once and passes the result down, so one request never sees the feature half on.
- Background jobs evaluate flags for the job's tenant at run time, not at enqueue time, unless the owner wants the enqueue-time decision.
- Turning a feature off never deletes its data; data written while on stays and is reachable again when it is turned back on.
- Schema changes behind a flag are additive (`backend/data/migrations.md`); both paths must work while the flag is mixed.
- Cleanup: every flag has `RemoveBy`; a weekly report lists flags past it or at 100% for more than 30 days; removal is a code change that deletes the branch and then the row.
- Frontend gets the evaluated flags for its tenant in one call (`/me/features`); it never receives other tenants' overrides or the rollout config.

### Advanced — adds

- Per-user targeting by role or user id within a tenant, still hashed for stable assignment.
- Experiments record exposure events with the variant, deduped per `(TenantId, FlagKey)`.
- Flag config pushed to other services through a versioned snapshot; services fall back to defaults when the snapshot is stale.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rollout raised from 10% to 20% | Every tenant in the 10% stays in; another 10% join; none drop out |
| Tenant override "off" while rollout is 100% | Off for that tenant; override wins over rollout |
| Kill switch on during an incident | Off for everyone from the next request on every instance (the write clears every cache); tenant overrides ignored |
| Feature turned off while a user has the page open | Next API call returns `404`/`403 FEATURE_DISABLED`; the UI shows a refresh message, no data lost |
| Job enqueued while on, runs after the flag turned off | Job checks at run time and exits without side effects (default) |
| Unknown flag key in code (typo or removed flag) | Evaluates to off and logs a warning; tests catch keys missing from the constants |
| Tenant downgrades from a plan that includes the feature | Off on next evaluation; data kept; re-upgrade shows it again |
| Old flags at 100% for months with both code paths | Listed in the cleanup report; the old branch is deleted, then the row |
| Data at 100×: 50k tenants, 200 flags, checked on every request | One cached lookup per tenant per TTL; overrides indexed by `(TenantId, Key)` and `(Key)`; no per-request query per flag |
| Client sends `X-Tenant-Id` of a beta tenant to reach a feature it does not have | Ignored: evaluation uses the session's tenant; the route returns `404` |
| Twice / parallel: two staff change the same flag at once | `Version` on the flag row; the second save gets `409 EDIT_CONFLICT`; both attempts audited |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function InRollout(FlagKey: string, TenantId: string, RolloutBps: number) {
  const Digest = createHash("sha256").update(`${FlagKey}:${TenantId}`).digest()
  return Digest.readUInt32BE(0) % 10_000 < RolloutBps
}

export async function IsEnabled(FlagKey: TFlagKey, Ctx: { TenantId: string; PlanId: string }) {
  const Flag = await CachedFlag(FlagKey)
  if (!Flag) return false
  if (Flag.KillSwitch) return false
  const Override = await CachedOverride(Ctx.TenantId, FlagKey)
  if (Override !== undefined) return Override
  if (Flag.PlanIds?.length) return Flag.PlanIds.includes(Ctx.PlanId)
  if (Flag.RolloutBps > 0) return InRollout(FlagKey, Ctx.TenantId, Flag.RolloutBps)
  return Flag.DefaultOn
}

export const RequireFeature = (FlagKey: TFlagKey) => createMiddleware(async (C, Next) => {
  if (!(await IsEnabled(FlagKey, C.get("Tenant")))) throw new AppError("NOT_FOUND", 404)
  await Next()
})
```

## Verify

- [ ] `[M]` Calling a disabled feature's endpoint directly returns 404/403, not only a hidden button.
- [ ] `[S]` For 10,000 tenant ids, raising rollout from 1000 to 2000 bps keeps every earlier tenant enabled.
- [ ] `[S]` Kill switch takes effect on the next request on every instance, before the TTL ends.
- [ ] `[S]` Every flag row has an owner and `RemoveBy`; the cleanup report lists the overdue ones.
- [ ] `[A]` Exposure events are recorded once per tenant and flag.

## Pitfalls

- **Random per request** → the feature flickers on and off for the same tenant → stable hash.
- **Client-only flags** → disabled features still reachable by API → server check.
- **Flags never removed** → every path doubles and nobody knows which is live → `RemoveBy` and a cleanup report.

## Related

`domains/saas/plans-limits.md` · `domains/saas/admin-console.md` · `backend/data/migrations.md` · `backend/reliability/caching.md` · `devops/deploy-zero-downtime.md`
