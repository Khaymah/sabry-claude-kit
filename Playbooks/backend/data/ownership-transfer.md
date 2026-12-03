# Ownership transfer

- **Situation:** an employee leaves and their customers, deals, tickets or projects must move to someone else; "transfer this project to Ahmed"; the company owner hands the account to a new owner; two managers reassign the same record at once; "the old owner still sees it"; moving a project to another workspace or company.
- **Skip when:** the record has no owner (shared by role only, `backend/auth/rbac.md`), or the move is a dispatch-style assignment with its own lifecycle (`domains/logistics/delivery-assignment.md`, `domains/crm/leads-pipeline.md` round-robin). Removing seats and the last-owner rule for billing: `domains/saas/seats-licensing.md`.
- **Decision:** a record's owner is one `OwnerId` column changed only by an explicit transfer: one conditional `UPDATE … WHERE "OwnerId" = <expected current owner>` plus a history row in the same transaction, to an active member of the same tenant allowed to own that record type; bulk transfers run as a batched job; the tenant's top `Owner` role moves only by the current owner, after re-authentication and the target's acceptance, and a tenant never has zero owners; moving records to another tenant is a copy with new ids, never an `UPDATE` of `TenantId`. Codes and expiry are defaults when the project has its own; the tenant check on the target and the conditional update are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Records with an owner: single transfer with history and permission checks |
| Standard | Staff turnover: bulk transfer job on deactivation, what moves with the record, notifications |
| Advanced | Account-owner handover with acceptance, cross-tenant moves, integrations owned by people |

## Rules

### Minimum — always, never cut

- The transfer request names the record, the target and the expected current owner; the `UPDATE` matches `TenantId`, `Id` and `OwnerId = expected`. No row: record missing or another tenant's → `404`; owner already changed → `409 OWNER_CHANGED` with the current owner.
- The target is loaded by `(TenantId, UserId)` and must be active and hold the permission to own the record type; anything else is `400 TRANSFER_TARGET_INVALID` (another tenant's user id gets the same `400` as a missing one, revealing nothing).
- Only the current owner or a user with the type's transfer permission (`Deals.Transfer`) may transfer; checked on the server per record.
- A history row `(EntityType, EntityId, FromUserId, ToUserId, ActorId, Reason, At)` and an audit entry in the same transaction (`backend/data/audit-log.md`). Reason ≤ 300 characters.
- Access follows the current owner at request time: permission checks read `OwnerId`, never a cached "my records" list that outlives the transfer.

### Standard — adds

- Define per record type what moves with it and what stays: open tasks, follow-ups and reminders move (their handlers read the current owner); past sales credit, `CreatedBy`, audit actors and sent messages stay (`domains/crm/sales-targets.md`).
- Deactivating a user does not orphan records: they stay owned and visible as "owner inactive" until a transfer job moves them to the chosen user; new work never routes to an inactive owner.
- Bulk transfer (all of a user's records, or a filter) is a background job in batches of 1,000 with one history row per record and one summary audit row; the request returns `202` with the operation id (`backend/api/long-running-operations.md`).
- Both the old and the new owner are notified once per transfer (one message per bulk job, not one per record).
- Files are stored by tenant and file id (`backend/files/signed-urls-storage.md`), so a transfer never moves objects; access is rechecked against the new owner.

### Advanced — adds

- Account-owner handover: the current owner re-authenticates, the target accepts within 7 days through a single-use token, and both steps run in a transaction that demotes the old owner to admin only after the new one is promoted. Any time, at least one `Owner` remains.
- Integrations tied to a person (their Google or WhatsApp connection, their API keys) are not transferred: they are listed, revoked with the person's departure, and reconnected by the new owner.
- Moving a project to another tenant: exported and imported as new rows with new ids, numbers from the target tenant's counters (`backend/data/ids-and-numbers.md`) and files copied under the target prefix; the source is archived. Never `UPDATE "TenantId"`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two managers transfer the same deal at once, to different people | The first `UPDATE … WHERE "OwnerId" = A` wins; the second matches nothing → `409 OWNER_CHANGED` showing the new owner |
| Target user belongs to another tenant (id guessed or copied) | `400 TRANSFER_TARGET_INVALID`, the same response as an unknown id; nothing changes |
| Transfer of another tenant's record id | `404 DEAL_NOT_FOUND`; no history row written |
| Transfer to the current owner | `200` with no change, no history row and no notification |
| Rep deactivated with 30,000 open leads | Leads stay assigned (shown "owner inactive"); the transfer job moves them in 30 batches of 1,000 with history; new leads skip the inactive rep |
| Target deactivated between choosing them and the job running | Each batch re-checks the target; the job stops with `TRANSFER_TARGET_INVALID`, batches done stay done, the rest wait for a new target |
| Old owner has the record open and saves after the transfer | Their permission is re-evaluated on save: if they lost access, `404`; if they still have role access, the `Version` check applies (`409 EDIT_CONFLICT`) |
| Owner tries to leave without handing over the account | `409 LAST_OWNER`; leaving is possible only after another owner accepted |
| Data at 100×: a user with 500k records | Job batches by `Id` keyset with index `(TenantId, OwnerId, Id)`; each batch one `UPDATE … WHERE "Id" IN (…) AND "OwnerId" = $from RETURNING`, plus one multi-row history insert |
| Twice / parallel: the bulk transfer job is retried after a crash | Batches filter `OwnerId = From`, so moved rows are skipped; history rows are written only for rows returned by the update; no double history |

## Example — Standard, Bun + Drizzle

```ts
export async function TransferDeal(TenantId: string, ActorId: string, DealId: string, ExpectedOwnerId: string, ToUserId: string, Reason: string) {
  if (Reason.length > 300) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Reason", Code: "too_big", Params: { Max: 300 } }])
  return InTenant(TenantId, async (Tx) => {
    await AssertCan(Tx, TenantId, ActorId, "Deals.Transfer", DealId)
    if (ExpectedOwnerId === ToUserId) return { Changed: false }
    const [Target] = await Tx.select({ Id: Users.Id }).from(Users)
      .where(and(eq(Users.TenantId, TenantId), eq(Users.Id, ToUserId), eq(Users.Status, "Active"))).limit(1)
    if (!Target || !(await HasPermission(Tx, TenantId, ToUserId, "Deals.Own"))) throw new AppError("TRANSFER_TARGET_INVALID", 400)
    const [Moved] = await Tx.update(Deals).set({ OwnerId: ToUserId, Version: sql`${Deals.Version} + 1` })
      .where(and(eq(Deals.TenantId, TenantId), eq(Deals.Id, DealId), eq(Deals.OwnerId, ExpectedOwnerId), NotDeleted(Deals)))
      .returning({ Id: Deals.Id })
    if (!Moved) {
      const [Current] = await Tx.select({ OwnerId: Deals.OwnerId }).from(Deals)
        .where(and(eq(Deals.TenantId, TenantId), eq(Deals.Id, DealId), NotDeleted(Deals))).limit(1)
      if (!Current) throw new AppError("DEAL_NOT_FOUND", 404)
      throw new AppError("OWNER_CHANGED", 409, { OwnerId: Current.OwnerId })
    }
    await Tx.update(Tasks).set({ AssigneeId: ToUserId })
      .where(and(eq(Tasks.TenantId, TenantId), eq(Tasks.DealId, DealId), eq(Tasks.AssigneeId, ExpectedOwnerId), eq(Tasks.Status, "Open")))
    await Tx.insert(OwnershipHistory).values({ TenantId, EntityType: "Deal", EntityId: DealId, FromUserId: ExpectedOwnerId, ToUserId, ActorId, Reason })
    await WriteAudit(Tx, { TenantId, ActorId, Action: "Deal.Transferred", EntityType: "Deal", EntityId: DealId, Changes: { OwnerId: [ExpectedOwnerId, ToUserId] } })
    await Enqueue(Tx, TenantId, "Notify.OwnershipTransferred", { DealId, FromUserId: ExpectedOwnerId, ToUserId })
    return { Changed: true }
  })
}
```

`AssertCan` and `HasPermission` are the project's RBAC checks (`backend/auth/rbac.md`); `AssertCan` throws `404 DEAL_NOT_FOUND` when the actor cannot see the deal, so a foreign id and a missing one look the same. Only the deal's open tasks of the old owner move; closed tasks keep their history.

Other stacks: the same conditional update in Prisma (`updateMany` with `OwnerId` in `where`, check `count`) or Laravel (`where('owner_id', $from)->update(...)`).

## Verify

- [ ] `[M]` Two parallel transfers of one record: one succeeds, one gets `409 OWNER_CHANGED` (test).
- [ ] `[M]` A target from another tenant gets `400 TRANSFER_TARGET_INVALID` and changes nothing.
- [ ] `[S]` Deactivating a user leaves their records visible and routes no new work to them.
- [ ] `[S]` A retried bulk job writes one history row per moved record.
- [ ] `[A]` Owner handover never leaves zero owners, even when acceptance and demotion race.

## Pitfalls

- **`UPDATE … SET "OwnerId" = $to WHERE "Id" = $id`** → silent overwrite of a concurrent transfer → match the expected owner.
- **Deleting a leaving user's records or nulling `OwnerId`** → lost history, orphaned work → transfer job.
- **`UPDATE "TenantId"` to move a project** → children, files, numbers and audit point at the wrong tenant → copy with new ids.

## Related

`backend/auth/rbac.md` · `backend/data/audit-log.md` · `domains/saas/seats-licensing.md` · `domains/crm/leads-pipeline.md` · `backend/workflows/bulk-operations.md`
