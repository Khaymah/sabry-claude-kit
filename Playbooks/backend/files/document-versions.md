# Document versions

- **Situation:** contracts, drawings, policies or reports uploaded again and again, "keep the old versions", "restore the version from last week", two people uploading a new version at the same time, "which version did the client sign?", storage growing because every save is a full copy, deleting old versions without deleting the signed one.
- **Skip when:** files never change after upload (receipts, ID scans): one `Files` row is enough. Field-level change history of records: `backend/data/audit-log.md`. Sharing and folder permissions: `domains/content/file-sharing.md`. Generated documents re-rendered from data: `backend/files/pdf-generation.md`.
- **Decision:** a `Documents` row is the stable identity and points to its current version; every upload is a new immutable `DocumentVersions` row (`VersionNo` unique per document, its own `FileId` and SHA-256) created with a conditional update on the document's `CurrentVersionNo` that the client read, so a stale upload gets `409`; restore is a new version that reuses the old file; versions referenced by a signature, approval or legal hold are frozen and never purged. Names, codes and retention counts are defaults when the project has none; the project's existing document model wins. Immutability of versions, tenant scoping and the frozen rule are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Re-uploads must not lose the old file: immutable versions, current pointer |
| Standard | Several editors, approvals or signatures: conflict check, restore, frozen versions, retention |
| Advanced | Regulated records: legal hold, check-out locks, storage dedupe across documents, retention reports |

## Rules

### Minimum — always, never cut

- A version is never overwritten or edited: new bytes → new `Files` row, new storage key, new `DocumentVersions` row. Only its note and status flags may change.
- `VersionNo` comes from the document row, locked (`FOR UPDATE`) or incremented with a conditional `UPDATE … RETURNING` inside the transaction that inserts the version; never `MAX(VersionNo) + 1` from a `SELECT`. `UNIQUE (TenantId, DocumentId, VersionNo)` backs it.
- Every read of any version (list, preview, download) checks the document's permission with the tenant filter; an old version is not less protected than the current one.
- The file of a version is `Ready` (uploaded, checked, scanned where required: `backend/files/virus-scanning.md`) before the version is created; a failed upload creates no version.

### Standard — adds

- New-version requests carry `BaseVersionNo` (the version the user was looking at); the update matches `WHERE "CurrentVersionNo" = $Base`, else `409 VERSION_CONFLICT` with the current version's number, author and time.
- Identical upload: SHA-256 equal to the current version's → no new version, `200` with the current version (`Details.Unchanged: true`).
- Restore version N creates version `Current + 1` with N's `FileId` and `RestoredFrom = N`; nothing is copied in storage and history stays linear.
- A version referenced by a signature, an approval (`backend/workflows/approvals.md`) or a sent email is `Frozen`; purge, delete and "replace" skip it.
- Retention (default: keep all versions for 1 year, then the last 20 plus every frozen one) runs as a job; a purged version keeps its row with `PurgedAt`, its file is deleted only when no other version references the same `FileId`.
- Each version records `CreatedBy`, `CreatedAt`, `Note` (≤ 500 chars) and `SizeBytes`; versions count against the tenant's storage quota.

### Advanced — adds

- Legal hold on a document freezes all its versions until released by a permission holder, audited.
- Check-out: an optional lock row with expiry (`backend/reliability/distributed-locks.md` leases) for teams that edit offline; the conflict check stays as the real guard.
- Storage dedupe across documents by SHA-256 per tenant (never across tenants).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ahmed and Mona both upload a new version based on v4 | The first gets v5; the second's update finds `CurrentVersionNo = 5 ≠ 4` → `409 VERSION_CONFLICT` naming v5's author; she reviews and uploads again with base 5 |
| Same file uploaded twice by mistake | Hash equals the current version's → no v6; `200` with v5 and `Unchanged: true` |
| Restore v2 when current is v7 | v8 is created pointing to v2's file with `RestoredFrom = 2`; v3–v7 remain |
| Retention job reaches v3, which the client signed | `Frozen` → skipped; never purged while frozen |
| Purge v4 whose file is also used by v9 (a restore of v4) | v4's row gets `PurgedAt`; the file stays because v9 references it |
| Attacker: tenant B requests `/documents/<A's DocumentId>/versions/3/download` | Document loaded with B's tenant → `404 DOCUMENT_NOT_FOUND`; the version id is never looked up alone |
| A user with view rights on the current version tries an old version after their access was removed | Same permission check per request → `404`; no cached signed URL outlives its minutes (`backend/files/signed-urls-storage.md`) |
| `BaseVersionNo` missing, negative or `99999999999` | `400 VALIDATION_FAILED` (positive integer within the int range) |
| Old rows: documents migrated from a system that overwrote files | Each gets v1 from its current file with `Note = 'Migrated'`; no fake history is invented |
| Data at 100×: 1M documents, 20M versions | List of documents joins only the current version through `CurrentVersionNo` and unique `(TenantId, DocumentId, VersionNo)`; a document's history reads by `("TenantId", "DocumentId", "VersionNo" DESC)` with a page limit of 50 |
| Twice / parallel: the same client retries a new-version request after a timeout | The retry carries the same `Idempotency-Key` and gets the first response (`backend/reliability/idempotency.md`); without it, its file's hash equals the new current version's → `200` with `Unchanged: true`, never a duplicate version |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AddVersion(TenantId: string, UserId: string, DocumentId: string, Body: { FileId: string; BaseVersionNo: number; Note?: string }) {
  return db.transaction(async (Tx) => {
    const [File] = await Tx.select({ Id: Files.Id, Sha256: Files.Sha256, SizeBytes: Files.SizeBytes }).from(Files)
      .where(and(eq(Files.TenantId, TenantId), eq(Files.Id, Body.FileId), eq(Files.OwnerId, UserId), eq(Files.Status, "Ready")))
    if (!File) throw new AppError("FILE_NOT_FOUND", 404)
    const [Doc] = await Tx.select({ CurrentVersionNo: Documents.CurrentVersionNo, CurrentSha256: Documents.CurrentSha256 }).from(Documents)
      .where(and(eq(Documents.TenantId, TenantId), eq(Documents.Id, DocumentId), eq(Documents.IsDeleted, false)))
      .for("update")
    if (!Doc) throw new AppError("DOCUMENT_NOT_FOUND", 404)
    if (Doc.CurrentSha256 === File.Sha256) return { VersionNo: Doc.CurrentVersionNo, Unchanged: true }
    if (Doc.CurrentVersionNo !== Body.BaseVersionNo) throw new AppError("VERSION_CONFLICT", 409, { CurrentVersionNo: Doc.CurrentVersionNo })
    const VersionNo = Doc.CurrentVersionNo + 1
    await Tx.insert(DocumentVersions).values({ TenantId, DocumentId, VersionNo, FileId: File.Id, Sha256: File.Sha256, SizeBytes: File.SizeBytes, CreatedBy: UserId, Note: Body.Note?.slice(0, 500) })
    await Tx.update(Documents).set({ CurrentVersionNo: VersionNo, CurrentSha256: File.Sha256, UpdatedAt: sql`now()` })
      .where(and(eq(Documents.TenantId, TenantId), eq(Documents.Id, DocumentId)))
    return { VersionNo, Unchanged: false }
  })
}
```

The route checks `Documents.Edit` on this document before calling (`backend/auth/rbac.md`) and validates `Body` with Zod. The `FOR UPDATE` on the document row serialises new versions of one document; the unique `(TenantId, DocumentId, VersionNo)` index is the last guard. The hash check runs before the base check, so a retry of an upload that already became the current version answers `Unchanged` instead of `409`. `Sha256` is computed by the upload's completion job from the stored bytes, never taken from the client.

Other stacks: S3 bucket versioning is not this design (no per-document permission, no frozen rule, no restore history); keep it only as a storage safety net. SharePoint or Google Drive versioning when documents already live there.

## Verify

- [ ] `[M]` Uploading a new version leaves the previous file downloadable and unchanged (hash check).
- [ ] `[M]` Two parallel new-version requests with different files on the same base: one `201`, one `409 VERSION_CONFLICT`.
- [ ] `[S]` Restore creates a new version and copies no bytes in storage.
- [ ] `[S]` The retention job never purges a frozen version (test with a signed version older than the window).
- [ ] `[A]` Legal hold blocks purge and delete of every version until released, with audit rows.

## Pitfalls

- **Overwriting the storage object on each upload** → the signed contract is gone → new key per version.
- **`MAX("VersionNo") + 1` read before insert** → two uploads get the same number or one fails with a raw unique error → locked document row.
- **Restore that deletes later versions** → history lost, audits fail → restore as a new version.

## Related

`backend/files/uploads.md` · `domains/content/file-sharing.md` · `backend/data/audit-log.md` · `backend/workflows/approvals.md` · `backend/data/data-retention.md` · `backend/data/concurrency.md`
