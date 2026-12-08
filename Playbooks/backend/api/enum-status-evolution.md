# Adding, renaming and removing enum values

- **Situation:** a new status or type on a live system ("add On Hold to subscriptions"), renaming `Canceled` to `Cancelled`, removing a status nobody uses, "the old app crashed on the new status", Postgres enum vs text, "`ALTER TYPE … ADD VALUE` failed in the migration", a report whose columns miss the new status.
- **Skip when:** which transitions are allowed and who may make them (`backend/workflows/state-machines.md`); statuses each tenant defines for itself are covered by the Standard rule below but their workflow by that file.
- **Decision:** enum values are stored as `text` with a `CHECK ("Status" IN (…))` generated from the one shared constant that also feeds the Zod schema; codes are PascalCase and never translated. Adding a value ships in order: clients and mappings that can handle it, then the widened constraint, then the code that writes it; renaming is add, write the new value, backfill in batches, map the old one, remove it once zero rows remain, never an in-place rename; removing needs zero rows and zero writers. Every client treats unknown values with a default branch, and old app versions receive a mapped value. Codes and the old-version mapping are defaults when the project has none; a project that already uses Postgres enum types keeps them with the rules below. Validation at the edge, the tenant filter, and partial indexes that match the status rules are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A status column on a live table: shared constant, `CHECK`, release order, exhaustive switches |
| Standard | Mobile apps or partners read the values: per-version mapping, aliases for renamed inputs, tenant-defined values |
| Advanced | Public API: enum changes in the changelog and contract diff, removal through deprecation |

## Rules

### Minimum — always, never cut

- One `as const` array per enum is the source for the Zod schema, the TypeScript type and the `CHECK` list in the migration; no second hand-typed list.
- Never integer codes whose meaning lives only in code, never translated labels in the column (`backend/data/i18n-content.md`).
- Adding a value: deploy readers first (switches, mappings, report columns), then the migration that widens the `CHECK`, then the writer. A writer deployed before the migration fails with `23514` as a `500`.
- Widening a `CHECK` on a big table: drop and add it `NOT VALID` in one migration, `VALIDATE CONSTRAINT` in the next, with `lock_timeout` set (`backend/data/migrations.md`).
- Every partial index and partial unique index that lists statuses is reviewed when a value is added: decide whether the new value belongs in it, rebuild `CONCURRENTLY` before the first write, in its own script outside `drizzle-kit migrate`'s transaction, with `indisvalid` checked (`backend/data/unique-business-keys.md`).
- Code that branches on the enum uses an exhaustive `switch` with a `never` default, so adding a value fails the typecheck where a decision is needed.
- Renaming never runs one `UPDATE … SET "Status" = 'New'` while old clients still send or expect the old value: add the new value, write it, backfill old rows in batches of a few thousand, keep reads mapping the old value, then remove it from the `CHECK` once a count shows zero.
- Every query that filters by status keeps its tenant filter; status filters accept only allow-listed values.

### Standard — adds

- Responses to mobile builds older than the one that knows the value carry a mapped value (`OnHold` → `PastDue` for versions below 3.4), chosen with the owner (`backend/api/versioning.md`); web clients get the real value.
- Inputs accept the old name of a renamed value as an alias for the deprecation window (`?Status=Canceled` → `Cancelled`), then `400` (`backend/api/api-deprecation-sunset.md`).
- Contracts document enums as open: clients must show unknown values with a generic label (`architecture/contract-first.md`).
- Reports and dashboards group unknown values under "Other" rather than dropping them; totals still add up (`backend/reporting/report-definitions.md`).
- Values a tenant defines (pipeline stages) live in a `(TenantId, Code, Label, Category)` table; code branches only on the fixed system `Category` (`Open`, `Won`, `Lost`), never on tenant codes. Deleting a stage still in use is `409 STATUS_IN_USE`.
- Existing Postgres enum types: `ALTER TYPE … ADD VALUE` works inside a transaction since PG 12, but the new value cannot be used until that transaction commits; a value can never be dropped, so removal means a new type and a column rewrite, or a move to `text` with `CHECK`.

### Advanced — adds

- Adding a value to a public enum is announced in the changelog; narrowing or removing is breaking in the contract diff (`quality/testability/contract-tests.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Code writing `OnHold` deployed before the migration | Release order prevents it; if it happens, the insert fails with `23514` and the error is a `500` with no partial write |
| New `OnHold` value, partial unique index "one live subscription" `WHERE "Status" IN ('Trial', 'Active')` | Owner decides whether `OnHold` is live; if yes, the index is rebuilt `CONCURRENTLY` with it before any write, otherwise a held customer could get a second subscription |
| Mobile build 3.2 receives `OnHold` | The response mapper sends `PastDue` to builds below 3.4; builds from 3.4 get `OnHold` |
| Rename `Canceled` → `Cancelled` on 2M rows | Both accepted during the window; backfill in batches of 5,000 per transaction; reads map `Canceled`; the old value leaves the `CHECK` when a count is zero |
| Old app filters `?Status=Canceled` after the rename | Mapped to `Cancelled` during the window; afterwards `400 VALIDATION_FAILED` |
| Input `Status: "active"` or `"نشط"` | `400 VALIDATION_FAILED`: codes are exact |
| Attacker: `?Status=Deleted` to list hidden rows | Not in the filter allow-list → `400`; soft-deleted rows are never reachable through a status filter |
| Old rows violate a narrower rule (a status being removed still has 12 rows) | The `CHECK` change waits; the 12 rows are migrated first, or the new constraint is added `NOT VALID` so it guards new writes while the rows are fixed. Under `NOT VALID` any `UPDATE` of those 12 rows fails with `23514` unless it also moves them off the old value |
| Tenant deletes a custom stage used by 40 deals | `409 STATUS_IN_USE { Count: 40 }`; the admin reassigns first |
| Data at 100×: widening the `CHECK` on a 50M-row table | `ADD CONSTRAINT … NOT VALID` takes a brief lock; `VALIDATE` scans without blocking writes; `lock_timeout = '3s'` makes the migration retry instead of queueing behind traffic |
| Twice / parallel: two branches each add a value to the same `CHECK` | The second migration regenerates the list from the merged constant; review catches a migration whose list drops a value added by the other |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SubscriptionStatuses = ["Trial", "Active", "OnHold", "PastDue", "Cancelled"] as const
export type TSubscriptionStatus = (typeof SubscriptionStatuses)[number]
export const SubscriptionStatus = z.enum(SubscriptionStatuses)

const StatusAliases: Record<string, TSubscriptionStatus> = { Canceled: "Cancelled" }
export const StatusFilter = z.string().max(30).transform((V) => (Object.hasOwn(StatusAliases, V) ? StatusAliases[V] : V)).pipe(SubscriptionStatus)

const MappedForOldBuilds: Partial<Record<TSubscriptionStatus, TSubscriptionStatus>> = { OnHold: "PastDue" }

export function StatusForClient(Status: TSubscriptionStatus, AppVersion: string | null) {
  const IsOldBuild = AppVersion !== null && CompareSemver(AppVersion, "3.4.0") < 0
  return IsOldBuild ? (MappedForOldBuilds[Status] ?? Status) : Status
}

export function HasAccess(Status: TSubscriptionStatus): boolean {
  switch (Status) {
    case "Trial":
    case "Active":
    case "PastDue":
      return true
    case "OnHold":
    case "Cancelled":
      return false
    default: {
      const Unhandled: never = Status
      throw new Error(`Unhandled subscription status ${Unhandled}`)
    }
  }
}
```

```sql
SET lock_timeout = '3s';
ALTER TABLE "Subscriptions" DROP CONSTRAINT "SubscriptionsStatusCheck";
ALTER TABLE "Subscriptions" ADD CONSTRAINT "SubscriptionsStatusCheck"
  CHECK ("Status" IN ('Trial', 'Active', 'OnHold', 'PastDue', 'Cancelled')) NOT VALID;
```

```sql
ALTER TABLE "Subscriptions" VALIDATE CONSTRAINT "SubscriptionsStatusCheck";
```

The two SQL blocks are two migrations applied in separate runs (the Drizzle migrator applies every pending migration in one transaction, which would hold the first block's exclusive lock through the whole scan), so the validating scan runs without it; `pg_get_constraintdef` prints the list as `= ANY (ARRAY[…])`. Checked on PostgreSQL 16. The `IN` list is generated from `SubscriptionStatuses` by the migration script, never typed by hand. `AppVersion` is the validated `X-App-Version` from `backend/api/versioning.md` (`null` for web), and `CompareSemver` is that file's helper. `Object.hasOwn` keeps `__proto__` from resolving to a prototype.

Other stacks: Prisma enums map to Postgres enum types (the `ADD VALUE` rules apply); Laravel stores strings with a `CHECK` added in a raw migration.

## Verify

- [ ] `[M]` The `CHECK` list in the database equals the shared constant (a test reads `pg_get_constraintdef`).
- [ ] `[M]` Adding a value to the constant fails the typecheck in every exhaustive `switch` until handled.
- [ ] `[M]` Every partial index whose predicate names statuses was reviewed in the PR that added the value.
- [ ] `[S]` A request with `X-App-Version: 3.2.0` receives `PastDue` for an `OnHold` row; `3.4.0` receives `OnHold`.
- [ ] `[S]` `?Status=Canceled` returns cancelled rows during the window and 400 after it.

## Pitfalls

- **`UPDATE … SET "Status" = 'Cancelled' WHERE "Status" = 'Canceled'` in one go** → long lock, and old apps that still send `Canceled` fail → add, backfill in batches, alias, then remove.
- **Writer deployed before the widened `CHECK`** → `23514` errors in production → migration first, writer after.
- **`switch` with a silent `default`** → the new value falls into the wrong branch → exhaustive switch with `never`.
- **New value forgotten in a partial unique index** → a duplicate "live" row slips in → review every status predicate.

## Related

`backend/workflows/state-machines.md` · `backend/data/migrations.md` · `backend/api/versioning.md` · `architecture/contract-first.md` · `backend/data/unique-business-keys.md` · `mobile/force-update.md`
