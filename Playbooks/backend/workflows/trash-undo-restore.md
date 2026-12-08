# Trash, undo and restore

- **Situation:** "Undo" toast after delete, a Trash or Recycle Bin screen, "restore the project I deleted yesterday with its tasks", "empty trash", items purged after 30 days, "I restored the folder but the files I deleted last week came back too", a webhook or email that went out for a delete that was undone.
- **Skip when:** the project hard-deletes by rule, or deletion is only the soft-delete columns with no restore screen: `backend/data/soft-delete.md` holds the columns, the `NotDeleted` helper, partial unique indexes and the purge job; this file adds batches, undo, the trash list and restore rules. Bulk delete undo: `backend/workflows/bulk-operations.md`.
- **Decision:** every delete action creates one `DeleteBatches` row and stamps its `Id` as `DeleteBatchId` on the root and on every child it cascades to in the same transaction; undo and restore are the same `RestoreBatch(BatchId)`, a guarded `InTrash → Restored` update followed by clearing exactly that batch's rows, with uniqueness and parent state re-checked. The delete is immediate (no delayed delete); outbound effects of a delete wait out the undo window. Names, windows and codes are defaults when the project has none, and the owner's or project's existing ones win; the tenant filter, permission checks and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Undo toast for single deletes, restore by an admin |
| Standard | Trash screen per user and per tenant, cascaded restore, purge after a retention period |
| Advanced | Restore of large trees as a job, per-type retention, legal hold that blocks purge |

## Rules

### Minimum — always, never cut

- Delete = soft delete now (`backend/data/soft-delete.md`); the "Undo" button calls the restore endpoint. Never delay the delete in the browser with a timer: closing the tab would then lose or keep it at random.
- A restore re-runs the checks a create would: unique keys (partial unique index violation → `409 RESTORE_CONFLICT` with the field), parent present and not deleted (`409 PARENT_DELETED { ParentType, ParentId }`), plan limits (`domains/saas/plans-limits.md`).
- Who may restore: the user who deleted it, or a role with `Trash.RestoreAny`; permanent delete needs `Trash.Purge` (`backend/auth/rbac.md`). Loads filter by tenant; another tenant's batch id → `404`.
- Personal-data deletion requests bypass the trash and go to the purge path (`backend/data/data-retention.md`).

### Standard — adds

- `DeleteBatches(Id, TenantId, EntityType, RootId, Label, RowCount, DeletedBy, DeletedAt, Status)` with `Status` `InTrash | Restored | Purged`; the trash screen lists batches, not every cascaded row, with "deleted 3 days ago, purged in 27 days".
- A child already deleted before its parent keeps its own earlier batch id, so restoring the parent does not bring it back.
- Counters and aggregates the delete changed (task counts, stock reserved, storage used) are reversed by the restore in the same transaction, with relative updates (`backend/data/concurrency.md`).
- Outbound effects of a delete (customer webhook `*.deleted`, emails, search de-indexing in an external service) go through the outbox with `AvailableAt = now() + UndoWindow` (default 15 s); the handler re-checks that the row is still deleted and sends nothing after an undo.
- The purge job moves `InTrash` batches older than `TrashRetentionDays` (`SystemSettings`, default 30) to `Purged` and hard-deletes or anonymises their rows in chunks of 1,000.
- Restore and delete write audit rows (`backend/data/audit-log.md`).

### Advanced — adds

- Restoring a batch above 5,000 rows runs as a job with progress (`backend/api/long-running-operations.md`); the batch shows `Restoring` meanwhile and refuses a second restore.
- Legal hold flag on a tenant or record blocks purge; per-type retention (invoices never purged by trash rules).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Undo pressed 2 s after delete | Batch restored; the delayed `Projects.Deleted` outbox row (webhook) finds the row restored and sends nothing |
| Undo toast gone, user opens Trash next week | The same batch is restorable there until purge |
| Folder deleted Monday (batch B2); a file in it was deleted Saturday (batch B1) | Restoring B2 brings back the folder and its other files; the file of B1 stays in Trash |
| Restore a task whose project is still in Trash | `409 PARENT_DELETED { ParentType: "Project", ParentId }`; the screen offers to restore the project first |
| Restore a customer whose email is now used by a new customer | `409 RESTORE_CONFLICT { Field: "Email" }`; the batch stays `InTrash` |
| Restore a batch that was purged last night | `404 TRASH_ITEM_NOT_FOUND` |
| A staff user restores a batch another user deleted, without `Trash.RestoreAny` | `403 FORBIDDEN`; another tenant's batch id → `404` |
| "Empty trash" while a restore of one batch is running | Both take the batch row lock; the purge updates only `WHERE "Status" = 'InTrash'`, so the batch being restored is skipped |
| Data at 100×: 2M rows in trash, trash screen | Lists `DeleteBatches` by index `("TenantId", "DeletedAt" DESC) WHERE "Status" = 'InTrash'`, keyset paged, 50 per page; cascaded rows found by index `("TenantId", "DeleteBatchId")` |
| Twice / parallel: Undo double-clicked, or two admins restore together | The guarded `InTrash → Restored` update matches once; the second call returns `200` with the restored state and changes nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DeleteProject(Ctx: TCtx, ProjectId: string) {
  return Db.transaction(async (Tx) => {
    const [Batch] = await Tx.insert(DeleteBatches)
      .values({ TenantId: Ctx.TenantId, EntityType: "Project", RootId: ProjectId, DeletedBy: Ctx.UserId, Status: "InTrash", Label: "", RowCount: 0 }).returning()
    const Stamp = { IsDeleted: true, DeletedAt: sql`now()`, DeletedBy: Ctx.UserId, DeleteBatchId: Batch.Id }
    const [Root] = await Tx.update(Projects).set(Stamp)
      .where(and(eq(Projects.TenantId, Ctx.TenantId), eq(Projects.Id, ProjectId), NotDeleted(Projects))).returning({ Name: Projects.Name })
    if (!Root) throw new AppError("PROJECT_NOT_FOUND", 404)
    const Children = await Tx.update(Tasks).set(Stamp)
      .where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.ProjectId, ProjectId), NotDeleted(Tasks))).returning({ Id: Tasks.Id })
    await Tx.update(DeleteBatches).set({ Label: Root.Name, RowCount: 1 + Children.length })
      .where(and(eq(DeleteBatches.TenantId, Ctx.TenantId), eq(DeleteBatches.Id, Batch.Id)))
    await Tx.insert(Outbox).values({ TenantId: Ctx.TenantId, AggregateId: ProjectId, Topic: "Projects.Deleted", Payload: { TenantId: Ctx.TenantId, ProjectId, BatchId: Batch.Id }, AvailableAt: sql`now() + interval '15 seconds'` })
    return { BatchId: Batch.Id }
  })
}

export async function RestoreBatch(Ctx: TCtx, BatchId: string) {
  try {
    return await Db.transaction(async (Tx) => {
      const [Batch] = await Tx.select().from(DeleteBatches)
        .where(and(eq(DeleteBatches.TenantId, Ctx.TenantId), eq(DeleteBatches.Id, BatchId))).for("update")
      if (!Batch || Batch.Status === "Purged") throw new AppError("TRASH_ITEM_NOT_FOUND", 404)
      if (Batch.Status === "Restored") return { Restored: true }
      if (Batch.DeletedBy !== Ctx.UserId && !Ctx.Permissions.has("Trash.RestoreAny")) throw new AppError("FORBIDDEN", 403)
      const Clear = { IsDeleted: false, DeletedAt: null, DeletedBy: null, DeleteBatchId: null }
      await Tx.update(Projects).set(Clear).where(and(eq(Projects.TenantId, Ctx.TenantId), eq(Projects.DeleteBatchId, BatchId)))
      await Tx.update(Tasks).set(Clear).where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.DeleteBatchId, BatchId)))
      await Tx.update(DeleteBatches).set({ Status: "Restored" })
        .where(and(eq(DeleteBatches.TenantId, Ctx.TenantId), eq(DeleteBatches.Id, BatchId), eq(DeleteBatches.Status, "InTrash")))
      await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Trash.Restored", EntityType: Batch.EntityType, EntityId: Batch.RootId })
      return { Restored: true }
    })
  } catch (E) {
    if (PgCode(E) === "23505") throw new AppError("RESTORE_CONFLICT", 409, { Field: ConstraintField(E) })
    throw E
  }
}
```

The `Projects.Deleted` handler loads the project with the tenant filter and returns without sending when `IsDeleted` is false or its `DeleteBatchId` is not the payload's `BatchId` (delete, undo, delete again inside 15 s sends one webhook, not two). `PgCode` reads the SQLSTATE from `cause.code` first, then `code` (drizzle-orm 0.44+ wraps driver errors), and `ConstraintField` maps `cause.constraint_name` to the field; the raw error is never returned or logged (its message holds the SQL and bound values). The parent check for restoring a lone task (`PARENT_DELETED`) runs before the updates: a task batch whose `ProjectId` row is deleted is refused. The route validates `BatchId` as a uuid at the edge. `PgCode` is the helper of `backend/data/advisory-locks.md` (reads `cause` first, since Drizzle wraps driver errors).

Other stacks: Laravel `SoftDeletes` plus a `delete_batch_id` column and `withTrashed()->where('delete_batch_id', $id)->restore()` inside a transaction.

## Verify

- [ ] `[M]` Undo restores the row and nothing else; a restore with a now-taken email returns 409.
- [ ] `[M]` Another tenant's batch id returns 404 on restore and purge.
- [ ] `[S]` A child deleted before its parent stays in Trash after the parent's restore.
- [ ] `[S]` Delete then undo within 15 s sends no webhook; delete without undo sends it once.
- [ ] `[S]` Two parallel restores of one batch: one restore, one audit row.
- [ ] `[A]` A held record is not purged after the retention period.

## Pitfalls

- **Restore by `ProjectId` instead of batch** → items deleted earlier on purpose come back → `DeleteBatchId`.
- **Delete delayed in the client until the toast closes** → tab closed, item never deleted (or deleted after the user left) → delete now, undo restores.
- **Webhook sent inside the delete transaction or at once** → customers sync a delete that was undone → outbox with `AvailableAt` and a re-check.
- **Restore skips the create checks** → duplicates and orphans → unique index errors mapped to 409, parent check.

## Related

`backend/data/soft-delete.md` · `backend/workflows/bulk-operations.md` · `backend/data/data-retention.md` · `backend/data/audit-log.md` · `architecture/events-side-effects.md`
