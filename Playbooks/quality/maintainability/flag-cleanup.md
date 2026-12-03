# Removing old feature flags

- **Situation:** "remove the old flags", a flag at 100% for months with both code paths still alive, nobody knows which branch is live, the cleanup report from the flag table, a flag the mobile app still reads, deleting a flag row broke a feature for everyone, experiments that ended long ago.
- **Skip when:** designing or evaluating flags (`IsEnabled`, rollout, overrides): `domains/saas/feature-flags.md`. Operational switches that stay forever: `backend/reliability/kill-switches.md`. Plan features: `domains/saas/plans-limits.md`. General dead code: `quality/maintainability/dead-code.md`.
- **Decision:** a flag is removed in two releases: first the code (the winning branch stays, the losing branch is deleted with its tests, routes, jobs and translations, and the key leaves the `TFlagKey` constants so the compiler finds every call site), then, once every instance, queued job and supported app version no longer reads it, the row and its overrides by migration. Removal starts when the flag passes its `RemoveBy` or has been at 100% (or 0%) for 30 days, after the owner decides what happens to tenants whose override disagrees with the winner. Periods and the report format are defaults when the project has its own; deleting the row before the code, and losing a security check that lived in the winning branch, are never allowed.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A handful of flags: each removal follows the two-release order |
| Standard | A flag table with owners and `RemoveBy`: weekly cleanup report, tenant overrides reviewed with the owner, code-to-row test |
| Advanced | Mobile clients or other services read flags: removal waits for the minimum supported version and every consumer's snapshot |

## Rules

### Minimum — always, never cut

- Order: code first, row later. With the row gone and the code still asking, the key is unknown and evaluates to off, so the feature disappears for everyone at once.
- The key is removed from the `TFlagKey` constants in the code release; every remaining `IsEnabled("OldKey", …)` becomes a type error, so no call site is missed.
- The losing branch goes completely: handlers, components, routes, job handlers, translation keys, tests and fixtures that only it used (`quality/maintainability/dead-code.md`).
- The winning branch keeps every authorization, tenant filter and validation it had; if the check lived only in the losing branch, it moves into the winner before the flag goes. The pinned cross-tenant `404` test runs on the remaining path.
- Data written in the losing branch's shape is migrated or backfilled before its reader is deleted (`backend/data/data-backfills.md`).

### Standard — adds

- Weekly report from one grouped query: flags past `RemoveBy`, or at full or zero rollout unchanged for 30 days, with their owner and the count of tenant overrides on each side.
- Before removing, the owner decides for each tenant whose override contradicts the winner (beta tenants kept off, a client who refused the new screen): accept the winner, or turn that behaviour into a real setting or plan entitlement.
- A test asserts every key in `TFlagKey` exists as a row; rows may briefly outlive the code between the two releases, never the other way.
- The admin flag screen lists only keys present in the code constants; a row whose key left the code shows "retired, no effect" and cannot be toggled.
- Jobs enqueued before the code release by the losing path are drained or handled before their handler is deleted (`quality/observability/queue-monitoring.md`).
- Web clients treat a missing flag as the old behaviour (`frontend/feature-flags-client.md`), so `/me/features` keeps sending the key with its final value until browser tabs opened before the code release are gone (default: one release cycle, or the app's forced-reload version check).

### Advanced — adds

- Mobile and other services read the evaluated flags (`/me/features`, snapshots): after the code release the server keeps returning the key with its final value until the minimum supported app version no longer reads it; only then the row goes.
- Experiments end with a recorded result (winner, metric, date) in the flag's description history before removal.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Someone deletes the `NewCheckout` row first "to clean the table" | Never in this order: the code still calls it, the key evaluates off and the old checkout returns for everyone; the migration is rejected in review because the key is still in `TFlagKey` |
| Flag at 100% for 4 months, 3 tenants have override "off" | Listed in the report with `OverridesOff = 3`; the owner decides per tenant before the code release; nothing changes for them silently |
| The losing branch held the only permission check for a bulk export | The check moves into the winning branch first; the export route keeps returning `404` for another tenant's ids and `403` without the permission (test) |
| Old app version 3.2 (still supported) treats a missing key as off | `/me/features` keeps sending `NewCheckout: true` until 3.2 is below the minimum supported version (force update), then the row is deleted |
| 120 jobs of the old export format queued when the code release deploys | Their handler stays until the queue for that job name is empty; the next release deletes it |
| A browser tab opened before the code release polls `/me/features` after the key was dropped | Its `useFlag` reads missing as off and flips to the old screen against an API that no longer serves it; prevented by keeping the final value in the response for one release cycle |
| Staff toggles the retired flag in the admin screen | The screen shows "retired, no effect" and refuses the change; there is nothing left that reads it |
| Data at 100×: 200 flags, 50,000 tenants, 400,000 override rows | The report is one grouped hash join over the overrides (about 130 ms for 400,000 rows, measured on PostgreSQL 16), run weekly; no query per flag |
| Twice / parallel: two developers start removing the same flag | The flag's `Owner` holds the removal; the report shows who; the second pull request is closed |
| Flag turned out to be a permanent ops switch ("pause WhatsApp") | Not removed: it moves to `SystemSettings` as `Kill.WhatsApp` (`backend/reliability/kill-switches.md`) and leaves the flag table |

## Example — Standard, Bun + Drizzle

```ts
export const FLAG_KEYS = ["NewCheckout", "ArabicInvoicePdf", "BulkSmsV2"] as const
export type TFlagKey = (typeof FLAG_KEYS)[number]

export async function StaleFlagsReport() {
  return db.execute<{ Key: string; Owner: string; RemoveBy: string; RolloutBps: number; OverridesOff: number; OverridesOn: number; InCode: boolean }>(sql`
    SELECT F."Key", F."Owner", F."RemoveBy", F."RolloutBps",
      count(O."TenantId") FILTER (WHERE O."Enabled" = false)::int AS "OverridesOff",
      count(O."TenantId") FILTER (WHERE O."Enabled" = true)::int AS "OverridesOn",
      F."Key" IN ${FLAG_KEYS} AS "InCode"
    FROM "FeatureFlags" F
    LEFT JOIN "TenantFlagOverrides" O ON O."Key" = F."Key"
    WHERE F."RemoveBy" < now()
       OR (F."RolloutBps" IN (0, 10000) AND F."UpdatedAt" < now() - interval '30 days')
    GROUP BY F."Key"
    ORDER BY F."RemoveBy"`)
}
```

```ts
import { expect, test } from "bun:test"

test("every flag key in code has a row", async () => {
  const Rows = await db.select({ Key: FeatureFlags.Key }).from(FeatureFlags)
  const InDb = new Set(Rows.map((R) => R.Key))
  expect(FLAG_KEYS.filter((K) => !InDb.has(K))).toEqual([])
})
```

`FLAG_KEYS` is a non-empty tuple of constants, so Drizzle expands it into `IN ($1, $2, $3)`; `"Key"` is the primary key of `FeatureFlags`, so selecting its columns with `GROUP BY F."Key"` is valid. `UpdatedAt` is set on every rollout change; add it to `FeatureFlags` (`domains/saas/feature-flags.md`) if the table lacks it. `InCode = false` marks rows ready for the second release. Release 1: remove the key from `FLAG_KEYS`, fix every type error by keeping the winner, delete the loser and its tests. Release 2 (after instances, queues and app versions moved on): a migration `DELETE FROM "TenantFlagOverrides" WHERE "Key" = 'NewCheckout'` then the flag row, recorded in the audit log.

Other stacks: LaunchDarkly, Unleash and GrowthBook mark flags stale and show code references; the order (code first, flag archived after) is the same.

## Verify

- [ ] `[M]` After release 1, `grep -rn "NewCheckout" Src/` finds nothing except the migration of release 2.
- [ ] `[M]` The cross-tenant and permission tests of the winning path pass after removal.
- [ ] `[S]` The weekly report lists every flag past `RemoveBy` with override counts.
- [ ] `[S]` Deleting a row whose key is still in `FLAG_KEYS` fails the code-to-row test.
- [ ] `[A]` `/me/features` still returns the final value for app versions at or above the minimum until the row is removed.

## Pitfalls

- **Row deleted before code** → unknown key evaluates off → feature vanishes in production → code first.
- **Only the `if` removed** → the losing branch's routes, jobs and translations stay as dead surface → delete what only it used.
- **Ignoring tenant overrides** → a client who opted out wakes up to the new behaviour → owner decides per tenant.
- **Flags that are really settings** → "cleanup" removes something a client relies on → move to settings or plans.

## Related

`domains/saas/feature-flags.md` · `frontend/feature-flags-client.md` · `quality/maintainability/dead-code.md` · `backend/reliability/kill-switches.md` · `backend/data/data-backfills.md` · `domains/saas/plans-limits.md`
