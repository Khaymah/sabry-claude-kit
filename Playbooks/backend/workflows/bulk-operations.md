# Bulk actions with per-item results

- **Situation:** "select all and archive", bulk delete, bulk assign to a user, bulk status change, apply a price change to the selected products, "select all 12,000 matching the filter", "some of them failed and we don't know which".
- **Skip when:** all lines must succeed or none (lines of one order, a stocktake): `backend/data/batch-edits.md`. The input is a file: `backend/files/import-export.md`.
- **Decision:** a bulk action takes explicit ids (up to 1,000, synchronous) or a filter (always a job); every item passes the same authorization and business rule as the single-item endpoint, items succeed or fail independently, and the result is `200` with each failure listed as `{ Id, Code }` (never `207`). Limits, codes and response shape are defaults when the project has none, and the owner's or project's existing ones win; the tenant filter, per-item rules and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Explicit ids from one page of a table, synchronous |
| Standard | "Select all by filter", jobs with progress, cancel, undo for deletes |
| Advanced | Millions of rows, throttling against the primary, scheduled bulk runs |

## Rules

### Minimum — always, never cut

- Validate at the edge: ids are an array of 1–1,000 valid ids of the project's id type, deduplicated; more → `400 VALIDATION_FAILED` with `{ Field: "Ids", Code: "too_big", Params: { Max: 1000 } }`; empty → `400 VALIDATION_FAILED` (`too_small`).
- Every item goes through the same rule as the single endpoint: a set-based guarded statement that repeats its conditions (`WHERE "Id" IN (…) AND "TenantId" = $t AND "Status" IN (…)`), or the single-item function per item. A raw `UPDATE … WHERE "Id" IN (…)` that skips the rule is the bug.
- Ids of another tenant are reported exactly like missing ids (`NOT_FOUND`); the response never reveals they exist.
- Response `200 { Succeeded: string[], Failed: [{ Id, Code }] }` even when some or all items fail, not `207` (a WebDAV status many clients and proxies do not handle); `4xx` only when the request itself is invalid. A project that already answers bulk calls another way keeps its shape.
- Bulk delete uses the project's soft delete (`backend/data/soft-delete.md`); an item still referenced fails with `IN_USE`, never a foreign-key `500` for the whole batch.

### Standard — adds

- "Select all by filter": the server counts the filter and returns `{ Count, ConfirmToken }`; the confirm call starts a job. The token binds the filter hash and an upper bound (`MaxId` or `CreatedAt <= StartedAt`) so rows created later are not touched. Unchecking rows after "select all" sends `ExcludedIds` (uuids, at most 1,000, validated at the edge) with the confirm call; the job adds `"Id" <> ALL(…)` through `notInArray` and the token's count is reported minus the excluded rows that matched. More than 1,000 exclusions → `400 VALIDATION_FAILED` (`ExcludedIds`, `too_big`); the client falls back to explicit ids or a narrower filter.
- Jobs: `BulkOperations(Id, TenantId, ActorId, Type, Filter, ExcludedIds uuid[], Status, Total, SucceededCount, FailedCount, LastId, ReportFileId)`; the POST returns `202 { OperationId }`; the client polls progress.
- Chunks of 500 by keyset on `Id`; each chunk is one transaction that applies the guarded statement, records failures and moves `LastId` and the counters, so a retried chunk resumes after `LastId` and never counts twice.
- One running operation per tenant and type: partial unique index `BulkOperations(TenantId, Type) WHERE "Status" IN ('Queued', 'Running', 'Cancelling')`; the insert that hits it → `409 BULK_IN_PROGRESS { OperationId }` of the running one.
- The actor's permission is re-checked per chunk; revoked → remaining items fail `PERMISSION_REVOKED` and the operation ends `Failed`.
- Cancel sets `Cancelling`, checked between chunks; completed chunks stay applied and are listed in the report.
- Rows changed by a bulk delete or archive carry `BulkOperationId`, so one "undo" restores exactly them.
- One audit entry per operation with the filter or ids and counts (`backend/data/audit-log.md`); notifications are one summary, not one per item, unless each item's owner must be told.

### Advanced — adds

- Statement timeout per chunk and a pause between chunks when replica lag or load is high.
- Very large runs scheduled off-peak (Cairo night) with an estimate shown before confirm.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 100 ids, 3 belong to another tenant | 97 processed; the 3 listed as `NOT_FOUND`, same as ids that never existed |
| The same id twice in the array | Deduplicated; processed and counted once |
| 1,001 ids | `400 VALIDATION_FAILED` (`Ids`, `too_big`, `Max: 1000`); nothing processed; the client offers "select by filter" |
| Id `"99999999999999999999"` or `"abc"` in the array | `400` naming the index; nothing processed |
| Archive 50 orders, 4 are `Shipped` and cannot be archived | 46 archived; 4 in `Failed` with `INVALID_TRANSITION` |
| Delete products, 2 are used on invoices | Those 2 fail `IN_USE`; the rest are soft-deleted |
| "Select all" counted 12,430; 50 new rows created before confirm | Bound from the token excludes them; 12,430 processed or fewer if some failed |
| Worker crashes in chunk 7 of 25 | The job retries from `LastId`; chunk 7 rolled back and runs again; counters stay exact |
| Data at 100×: 1.2M rows by filter | Keyset chunks of 500, no `OFFSET`, no array of all ids in memory; progress written per chunk |
| Twice / parallel: user presses Apply twice | Idempotency key on the POST returns the same `OperationId` (`backend/reliability/idempotency.md`); a different second operation of the same type gets `409 BULK_IN_PROGRESS` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const BulkArchiveSchema = z.object({
  Ids: z.array(z.string().uuid()).min(1).max(1000).transform((Ids) => [...new Set(Ids)]),
})

export async function BulkArchiveOrders(TenantId: string, ActorId: string, Ids: string[]) {
  return Db.transaction(async (Tx) => {
    const Done = await Tx.update(Orders)
      .set({ Status: "Archived", ArchivedBy: ActorId, ArchivedAt: sql`now()` })
      .where(and(eq(Orders.TenantId, TenantId), inArray(Orders.Id, Ids), inArray(Orders.Status, ["Delivered", "Cancelled"])))
      .returning({ Id: Orders.Id })
    const Succeeded = new Set(Done.map((R) => R.Id))
    const Rest = Ids.filter((Id) => !Succeeded.has(Id))
    const Found = Rest.length
      ? await Tx.select({ Id: Orders.Id }).from(Orders).where(and(eq(Orders.TenantId, TenantId), inArray(Orders.Id, Rest)))
      : []
    const Exists = new Set(Found.map((R) => R.Id))
    const Failed = Rest.map((Id) => ({ Id, Code: Exists.has(Id) ? "INVALID_TRANSITION" : "NOT_FOUND" }))
    await WriteAudit(Tx, { TenantId, ActorId, Action: "Order.BulkArchived", EntityType: "Order", EntityId: null, Changes: { Ids: [...Succeeded] } })
    return { Succeeded: [...Succeeded], Failed }
  })
}
```

Two statements for any number of ids up to the cap. When the single-item rule has side effects (stock, history), call the shared guarded function per item inside its own savepoint instead, still under the cap.

Other stacks: Laravel `whereIn(...)->whereIn('status', ...)->update()` plus a re-read of the rest; Prisma `updateMany` returns only a count, so select the ids first under `FOR UPDATE`.

## Verify

- [ ] `[M]` A mixed batch (valid, wrong status, other tenant, missing) returns each in the right list; only valid ones changed.
- [ ] `[M]` 1,001 ids return 400 and change nothing.
- [ ] `[S]` Killing the worker mid-run and retrying gives the same final counts as an uninterrupted run.
- [ ] `[S]` Rows created after "select all" was counted are untouched.
- [ ] `[S]` Undo of a bulk delete restores exactly the rows of that operation.

## Pitfalls

- **`UPDATE … WHERE "Id" IN (…)` without the single-item conditions** → bulk bypasses the rules → repeat the guard or call the shared function.
- **One transaction for 100k rows** → long locks and a full rollback on one bad row → chunks with per-item results.
- **Collecting all filter ids in memory first** → memory spike and stale ids → keyset chunks with a bound.
- **An email per item** → 10k emails to one admin → one summary.

## Related

`backend/data/batch-edits.md` · `backend/files/import-export.md` · `backend/reliability/background-jobs.md` · `backend/data/soft-delete.md` · `backend/workflows/state-machines.md` · `quality/performance/round-trips.md`
