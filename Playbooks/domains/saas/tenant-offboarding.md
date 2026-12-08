# Tenant offboarding and deletion

- **Situation:** a company cancels ("العميل لغى الاشتراك"), grace period before data goes, "can we get our data back", account suspended for non-payment, deleting a tenant completely, reactivating within the grace period.
- **Skip when:** tenants are never deleted by policy (keep forever) and the owner has confirmed that against the privacy law. One person's account deletion: `backend/data/data-retention.md`.
- **Decision:** offboarding is a tenant status machine (`active → canceled (read-only) → pending_deletion → deleted`) with dates stored on the tenant; access is cut by status, not by deleting anything; after the grace period a job deletes all tenant-owned rows and files in batches, keeps only what law or accounting requires (invoices, tax records) in a minimal anonymised form, and records the deletion; reactivation is possible until the purge starts. Durations, statuses and codes below are defaults when the project has none; the owner's policy and the law win. Tenant filter, audited and batched purges and keeping legally required records stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Cancel → read-only → manual deletion by staff with a checklist |
| Standard | Automatic grace period, export offered, scheduled purge job, reactivation, deletion certificate |
| Advanced | Per-tenant retention contracts, data in several stores (search, cache, analytics, backups), legal holds |

## Rules

### Minimum — always, never cut

- Cancellation never deletes data at once; it sets `Status` and dates (`CanceledAt`, `AccessEndsAt`, `DeleteAfter`) on the tenant.
- Access is decided by the tenant status in middleware: `canceled` → read and export only; `suspended` (non-payment, `domains/billing/dunning.md`) → read-only or login page per the owner; `pending_deletion` and `deleted` → no access.
- Only the tenant owner (or staff through the admin console with a reason, `domains/saas/admin-console.md`) can cancel or request deletion, re-authenticated in the same request; both are audited. Any other member, or another tenant's id, gets `404`.
- Invoices, payments and tax records are kept for the legally required period (Egypt: the period comes from the owner's accountant or lawyer and is stored as a setting with its effective date, never assumed) with the tenant's identity reduced to what the law needs (`backend/data/data-retention.md`).

### Standard — adds

- Default timeline: subscription cancel at period end (`domains/billing/subscriptions.md`) → `canceled` at `CurrentPeriodEnd` → read-only grace of 30 days → `pending_deletion` → purge within 7 days. Durations from `SystemSettings`, per-tenant overrides by contract.
- The owner is notified at cancel, 7 days and 1 day before deletion, each with an export link (`domains/saas/tenant-data-export.md`); notices are idempotent jobs.
- Reactivation in `canceled`: pay (or resubscribe) → `active`, nothing restored because nothing was deleted. In `pending_deletion` before the purge starts: staff only. After purge starts: `409 TENANT_DELETING`.
- Purge job: runs on a queue created with `policy: "singleton"` and `singletonKey = Purge:<TenantId>` so two runs of one tenant never overlap (`backend/reliability/background-jobs.md`), starts with a guarded update that sets `PurgeStartedAt` (which also ends reactivation), iterates the tenant table registry in dependency order (children first), deletes in batches by `TenantId` (default 5,000 rows per statement, short transactions), deletes the storage prefix, removes search index entries, cache keys and queued jobs for the tenant, then marks `deleted`. Resumable: rerunning continues where it stopped.
- Kept records (invoices, tax documents) are moved or kept with `TenantId` and a `RetainUntil`; a later retention job deletes them when the period ends.
- Memberships: users who belong only to this tenant are deactivated and their personal data deleted per retention; users in other tenants keep their accounts.
- External resources are cleaned: custom domains released (`domains/saas/white-label.md`), API keys revoked, webhooks disabled, provider customer records closed.
- A `TenantDeletions` row (tenant id, requested by, timestamps, per-table counts) remains as proof; it holds no personal data.
- Backups: deleted data ages out with backup retention; restoring a backup re-applies the deletion list before the system goes live (`devops/backups-restore.md`).

### Advanced — adds

- Legal hold flag that blocks the purge and is audited.
- Deletion across analytics warehouses and third-party processors, tracked per system.
- Signed deletion certificate sent to the customer on request.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Owner cancels mid-period | Access continues to period end; then `canceled` read-only; no refund unless the owner's policy says so |
| Tenant pays again on day 20 of grace | Back to `active` immediately, all data intact |
| Tenant asks to come back after the purge started | `409 TENANT_DELETING`; after completion only a new signup is possible |
| Purge job killed after 60% of tables | Rerun continues; tables already empty are skipped; tenant stays `pending_deletion` until done |
| A table added recently is not in the registry | Schema test fails in CI; purge never leaves orphaned tenant rows |
| User belongs to the deleted tenant and another one | Membership removed; user account and other tenant untouched |
| Invoices needed for tax after deletion | Kept with minimal identity until `RetainUntil`; not visible in any product view |
| Suspended for non-payment, never cancels | Moves through the same grace and deletion timeline per policy, with notices; never deleted without notice |
| Old cancelled tenants from before this policy existed | Migration assigns `DeleteAfter` from today plus notice period, never retroactively deleting at once |
| Data at 100×: tenant with 30M rows and 500 GB files | Batched deletes of 5,000 with short transactions and pauses, off-peak in Cairo time; every registry table has an index leading with `"TenantId"` (schema test) so each batch is an index scan, not a sequential scan of the whole table; storage deletion by prefix in pages; no `DELETE` of 30M rows in one statement |
| Twice / parallel: owner clicks "Cancel" twice, or the purge is scheduled twice | Status transition `active → canceled` succeeds once (`WHERE "Status" = 'active'`); the purge's guarded claim and its batched deletes are idempotent, so a second run deletes nothing new |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PurgeTenant(Job: { data: { TenantId: string } }) {
  const { TenantId } = Job.data
  const [Tenant] = await db.update(Tenants).set({ PurgeStartedAt: sql`COALESCE(${Tenants.PurgeStartedAt}, now())` })
    .where(and(eq(Tenants.Id, TenantId), eq(Tenants.Status, "pending_deletion"), lte(Tenants.DeleteAfter, new Date()), eq(Tenants.LegalHold, false)))
    .returning()
  if (!Tenant) return
  const Counts: Record<string, number> = {}
  for (const Table of TENANT_TABLES_CHILDREN_FIRST) {
    if (Table.Retain) continue
    for (;;) {
      const Deleted = await db.execute(sql`
        DELETE FROM ${sql.identifier(Table.Name)} WHERE ctid IN (
          SELECT ctid FROM ${sql.identifier(Table.Name)} WHERE "TenantId" = ${TenantId} LIMIT 5000)`)
      Counts[Table.Name] = (Counts[Table.Name] ?? 0) + Deleted.count
      if (Deleted.count < 5000) break
    }
  }
  await DeleteStoragePrefix(`tenants/${TenantId}/`)
  await db.transaction(async (Tx) => {
    await Tx.insert(TenantDeletions).values({ TenantId, Counts, CompletedAt: new Date() })
    await Tx.update(Tenants).set({ Status: "deleted", Name: "deleted", Slug: null }).where(eq(Tenants.Id, TenantId))
  })
}
```

Table names come from the code registry only. Reactivation is a guarded update `WHERE "Status" IN ('canceled', 'pending_deletion') AND "PurgeStartedAt" IS NULL`; no row back → `409 TENANT_DELETING`.

## Verify

- [ ] `[M]` Cancelling leaves every row in place and the tenant read-only.
- [ ] `[S]` Reactivation during grace restores full access with no data loss.
- [ ] `[S]` After purge, no table in the registry has rows for the tenant except retained ones; storage prefix is empty.
- [ ] `[S]` Killing the purge mid-way and rerunning finishes without errors or orphans.
- [ ] `[A]` A legal hold blocks the purge and the attempt is audited.

## Pitfalls

- **`DELETE FROM "Tenants"` with `ON DELETE CASCADE`** → one giant transaction, locks, and invoices lost → batched purge with retained tables.
- **Deleting on the cancel click** → no way back for a customer who changes their mind → grace period.
- **Forgetting files, search and caches** → "deleted" data still served → purge every store.

## Related

`backend/data/data-retention.md` · `domains/saas/tenant-data-export.md` · `domains/billing/subscriptions.md` · `domains/billing/dunning.md` · `backend/data/multi-tenancy.md` · `devops/backups-restore.md`
