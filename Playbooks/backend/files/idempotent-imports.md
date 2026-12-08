# Re-runnable imports

- **Situation:** "the user uploaded the same Excel twice", the import crashed halfway, "half the rows went in", rows with errors in a big file, "should we import the valid rows or nothing", a sync file that arrives every night, reverting a bad import.
- **Skip when:** the basic import flow (stream parse, API schema per row, preview, chunked upserts, BOM, formula injection) is what you need: `backend/files/import-export.md`. This file adds what makes an import safe to repeat, resume and undo.
- **Decision:** an import is a row keyed by `(TenantId, Type, FileHash)`, so the same file returns the existing import; the partial-commit policy is chosen per import type and shown in the preview (default: nothing is applied while any row has an error); applying is chunked with a checkpoint (`LastRow`) in each chunk's transaction, so a crash resumes instead of repeating; every touched row records `ImportId` and its previous values, so an import can be reverted. Names and defaults apply when the project has none; the owner's partial-commit choice wins; natural-key upserts and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Imports a person runs by hand, under ~5k rows |
| Standard | Large files, crash-safe resume, re-uploads, a clear partial policy |
| Advanced | Recurring sync files, delete-missing mode, revert |

## Rules

### Minimum — always, never cut

- Hash the file bytes (SHA-256) at upload; a second upload of the same file for the same tenant and type returns the existing import (`200` with its id and status), unless the user explicitly asks to "import again".
- Writes are upserts on the natural key (`import-export.md`); an unchanged row is counted `Unchanged` and not written, so `UpdatedAt` and audit stay quiet.
- The partial-commit policy is explicit per import type: `AllOrNothing` (default) or `ValidRowsOnly` (owner's choice, typical for large catalogues). The preview states which, with counts.
- Under `AllOrNothing`, any row error → nothing applied; the user downloads the error report, fixes, re-uploads.
- Duplicate natural keys inside the file are an error on every row after the first, never "last one wins".

### Standard — adds

- `Imports(Id, TenantId, Type, FileHash, Policy, Status, Total, Created, Updated, Unchanged, Failed, LastRow, ErrorReportFileId)`, unique `(TenantId, Type, FileHash)` where `Status NOT IN ('Reverted', 'Superseded')`. `Status` moves `Validating` → `Previewed` (or `NeedsFix` under `AllOrNothing`) → `Applying` → `Applied` (every chunk done; `Failed` counts row errors) or `Failed` (the job gave up; `LastRow` says where); later `Reverted` or `Superseded`. The UI (`frontend/import-export-ui.md`) shows `Applied` and `Failed` as the final states.
- Apply runs in chunks of 1,000 rows; each chunk is one transaction that upserts the rows, writes `ImportChanges` and sets `LastRow` and the counters. A retried job resumes from `LastRow + 1`.
- `AllOrNothing` above what one transaction can hold (default 50k rows) stages rows into `ImportRows` first and applies with one set-based statement inside one transaction, with a statement timeout; otherwise the type must use `ValidRowsOnly`.
- `ImportChanges(ImportId, EntityId, Action, Before jsonb)` lets a revert restore updated rows and delete created ones; revert is refused for rows changed after the import (`409 CHANGED_SINCE_IMPORT` per row in the report).
- The file is re-validated against current data at apply time, not only at preview (a product deleted between preview and confirm becomes a row error).
- One import in progress per tenant and type, with the partial unique index of `backend/files/import-export.md` (`Imports(TenantId, Type) WHERE "Status" IN ('Validating', 'Applying')`): a different file uploaded or confirmed while another of that type is in progress gets `409 IMPORT_IN_PROGRESS`. A pg-boss `singletonKey` alone does not enforce this: it deduplicates only on queues created with a `short`, `singleton`, `stately` or `exclusive` policy, and dropping the second job would leave its import stuck.

### Advanced — adds

- Sync mode for recurring files: rows absent from the file are archived only when the import type says `Mode = Mirror` and the file passes a sanity check (row count within 20% of the last import), so a truncated file cannot wipe a catalogue.
- Imports from SFTP or a provider keyed by the provider's file name and hash.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same file uploaded again a minute later | Same hash → existing import returned; no second preview or apply |
| Same rows, file re-saved in Excel (different bytes) | New hash → new import; every row upserts as `Unchanged`; counts show 0 created, 0 updated |
| `AllOrNothing`, 3 bad rows out of 10,000 | Nothing applied; preview lists the 3 with sheet row numbers; status `NeedsFix` |
| `ValidRowsOnly`, 3 bad rows out of 10,000 | 9,997 applied; error report has 3 rows that can be fixed and uploaded alone |
| Worker killed during chunk 6 of 10 | Chunk 6 rolled back; the retried job resumes after `LastRow` of chunk 5; final counts equal a clean run |
| Product deleted between preview and confirm | That row fails at apply with `NOT_FOUND`; policy decides whether the rest goes in |
| `Mirror` file with 200 rows where the last import had 10,000 | Refused `409 SYNC_SANITY_CHECK`; nothing archived; the admin confirms or uploads the full file |
| Revert after someone edited 2 imported products | Those 2 listed as `CHANGED_SINCE_IMPORT` and left as they are; the rest reverted |
| Import exceeding the plan's product quota | Checked at preview with the remaining quota (`backend/reliability/quotas-soft-limits.md`); `AllOrNothing` fails whole, `ValidRowsOnly` applies up to the quota and reports the rest |
| Data at 100×: 1M-row file | Streamed, staged in `ImportRows`, applied in 1,000 chunks of 1,000 rows (one upsert statement each, a few hundred ms per chunk); memory flat; progress per chunk |
| Another tenant's `ImportId` in confirm or revert | Loaded by `(TenantId, Id)` → `404`; nothing applied |
| Twice / parallel: confirm clicked twice, or two tabs confirm the same import | Guarded `Previewed → Applying` update; the second gets `409 IMPORT_ALREADY_STARTED` with the current progress |

## Example — Standard, Bun + Drizzle

```ts
export async function StartImport(Ctx: TCtx, Type: TImportType, FileId: string) {
  const Hash = await Sha256OfStoredFile(Ctx.TenantId, FileId)
  const [Created] = await Db.insert(Imports)
    .values({ TenantId: Ctx.TenantId, Type, FileId, FileHash: Hash, Policy: ImportPolicies[Type], Status: "Validating", LastRow: 1 })
    .onConflictDoNothing()
    .returning()
  if (Created) {
    await Boss.send("Imports.Validate", { ImportId: Created.Id })
    return Created
  }
  const Existing = await GetImportByHash(Ctx.TenantId, Type, Hash)
  if (!Existing) throw new AppError("IMPORT_IN_PROGRESS", 409)
  return Existing
}

export async function ApplyChunk(TenantId: string, ImportId: string, Rows: TStagedRow[]) {
  await Db.transaction(async (Tx) => {
    const [Imp] = await Tx.select({ TenantId: Imports.TenantId, Status: Imports.Status, LastRow: Imports.LastRow }).from(Imports)
      .where(and(eq(Imports.TenantId, TenantId), eq(Imports.Id, ImportId))).for("update")
    if (!Imp || Imp.Status !== "Applying") return
    const Pending = Rows.filter((R) => R.Row > Imp.LastRow)
    if (Pending.length === 0) return
    const Result = await UpsertProducts(Tx, Imp.TenantId, ImportId, Pending)
    await Tx.update(Imports).set({
      LastRow: Pending[Pending.length - 1].Row,
      Created: sql`${Imports.Created} + ${Result.Created}`,
      Updated: sql`${Imports.Updated} + ${Result.Updated}`,
      Unchanged: sql`${Imports.Unchanged} + ${Result.Unchanged}`,
    }).where(and(eq(Imports.TenantId, TenantId), eq(Imports.Id, ImportId)))
  })
}
```

`UpsertProducts` does one `INSERT … ON CONFLICT ("TenantId", "Sku") DO UPDATE … WHERE (columns) IS DISTINCT FROM (excluded columns)` and writes `ImportChanges` from the old values it captured with `FOR UPDATE`. `LastRow` starts at 1 (the header). The unique index on `FileHash` is partial (`WHERE "Status" NOT IN ('Reverted', 'Superseded')`); "import again" marks the old one `Superseded` first, in the same transaction as the new insert.

## Verify

- [ ] `[M]` Uploading the same file twice yields one import and one set of changes.
- [ ] `[M]` Under `AllOrNothing`, one bad row leaves the database unchanged.
- [ ] `[S]` Killing the worker mid-apply and retrying gives the same counts and data as an uninterrupted run.
- [ ] `[S]` A re-saved identical file reports all rows `Unchanged` and writes no audit entries.
- [ ] `[A]` Revert restores the previous values except rows edited after the import, which are reported.
- [ ] `[A]` A truncated mirror file archives nothing.

## Pitfalls

- **Counters incremented outside the chunk transaction** → wrong totals after a retry → same transaction as the rows.
- **Resuming by "count rows already in the table"** → duplicates or skips → `LastRow` checkpoint.
- **Silent `ValidRowsOnly`** → users think everything went in → policy shown in the preview and summary.
- **Mirror mode without a sanity check** → a half-exported file deletes half the catalogue → row-count guard.

## Related

`backend/files/import-export.md` · `backend/data/batch-edits.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md` · `backend/workflows/bulk-operations.md`
