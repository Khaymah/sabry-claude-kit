# Full tenant data export

- **Situation:** "the client wants all their data", export everything before cancelling, a backup download for one company, data portability, migrating a tenant to another system, a large tenant whose export times out.
- **Skip when:** the request is one person's own data (`security/personal-data.md`) or one list as CSV (`backend/files/import-export.md`).
- **Decision:** a tenant export is a background job that reads every tenant-owned table from one consistent snapshot, streams each table by keyset pages into files (JSON Lines or CSV per table plus the tenant's uploaded files and a manifest with counts and checksums), zips them into private storage and delivers a time-limited link to the requesting admin only; the table list comes from the schema registry so a new table cannot be forgotten. Formats, retention and codes below are defaults when the project has none; the owner's rules and existing code win. Tenant filter on every read, authorisation, private storage and audit stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small tenants, a few tables, export on request by staff |
| Standard | Self-serve export by tenant owners, large tenants, files included, offboarding |
| Advanced | Scheduled exports, incremental exports, re-import into another environment, data residency |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId`, set from the export request row, never from a parameter in the download URL (`backend/data/multi-tenancy.md`).
- Only the tenant owner (or a role with `Tenant.Export`) can request it; staff exports go through the admin console with a reason (`domains/saas/admin-console.md`).
- The archive is stored privately; the requester gets an app link (`GET /exports/:Id/download`, valid 7 days by default) that re-checks the signed-in member, tenant and permission, then redirects to a presigned URL that lives minutes (`backend/files/signed-urls-storage.md`).
- Secrets never leave: password hashes, API key hashes, OAuth tokens, payment tokens, encryption keys and other tenants' data are excluded by an explicit deny list per column.
- Request, completion and each download are audit rows (`backend/data/audit-log.md`).

### Standard — adds

- Tables to export come from a registry of tenant-owned tables (`TenantTables`), checked by a test against the schema: every table with a `TenantId` column is either exported or explicitly excluded with a reason.
- The job runs in one `REPEATABLE READ` read-only transaction (or from a snapshot id shared by parallel workers via `pg_export_snapshot`), so the files are consistent with each other.
- Each table is read by keyset on `Id` in pages (default 5,000) through an index leading with `("TenantId", "Id")`, selecting the registry's allowed columns only (so denied columns are never even read), and streamed to the file; memory stays flat (`quality/performance/memory.md`). Never `SELECT *` into an array.
- Files (uploads) are copied by listing the tenant's storage prefix, streamed into the archive or exported as a second archive with a manifest of paths and hashes.
- `manifest.json`: schema version, export time, tenant id, per table row count and SHA-256 of each file. CSV cells are protected against formula injection and written UTF-8 with BOM if CSV is chosen.
- Personal data of the tenant's own customers is included (it is the tenant's data) but encrypted columns are decrypted only if the owner allows; otherwise exported masked and documented in the manifest.
- One export per tenant at a time: partial unique index `TenantExports(TenantId) WHERE "Status" IN ('Queued', 'Running')`; a second request returns the running one's id and status (`backend/reliability/background-jobs.md`).
- Requests are rate-limited (default 3 per day per tenant); archives are deleted after the link expiry by a retention job.
- Progress (`tables done / total`) stored on the request row; the owner is notified by email when ready (`domains/messaging/notifications.md`).

### Advanced — adds

- Export split into parts of a maximum size (default 2 GB) for very large tenants.
- Import tool that reads the same format into a fresh tenant, remapping ids.
- Archive encrypted with a password chosen by the requester; storage region per tenant.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tenant writes orders while the export runs | Export reflects the snapshot time; orders written after it are not half-included |
| New table added last sprint, not in the registry | Schema test fails in CI; the export never silently omits it |
| Column `PasswordHash` or `ApiKeyHash` in an exported table | Removed by the deny list; manifest lists excluded columns |
| A member without `Tenant.Export` opens the link | `403`; the link is bound to the tenant and permission, not public |
| Link opened after 7 days | `410 EXPORT_EXPIRED`; archive already deleted |
| Worker killed half-way | Job retries from the start (or from the last completed table with the same snapshot if supported); partial archives are deleted |
| Tenant cancelled and in grace period | Export allowed for owners during grace (`domains/saas/tenant-offboarding.md`) |
| Old rows with `TenantId` null from before multi-tenancy | Not exported; a data-quality check flags them for fixing |
| Data at 100×: tenant with 40M rows and 200 GB files | Keyset paging per table on `("TenantId", "Id")`, streaming, parts of 2 GB, runs on a worker with its own pool against a read replica, so the hours-long snapshot does not hold back vacuum on the primary; the request returns `202` immediately |
| Member of tenant B opens tenant A's export id | Lookup filters by the member's tenant: `404`, never a redirect to the archive |
| Twice / parallel: the owner clicks "Export" three times | The partial unique index lets one request row in; the other two return its id and status; one job runs |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ExportTenant(Job: { data: { ExportId: string; TenantId: string } }) {
  const { ExportId, TenantId } = Job.data
  const Archive = await OpenPrivateArchive(`exports/${TenantId}/${ExportId}.zip`)
  const Manifest: TManifest = { TenantId, CreatedAt: new Date().toISOString(), Tables: [] }
  await db.transaction(async (Tx) => {
    for (const Table of TENANT_TABLES) {
      const Out = Archive.Entry(`${Table.Name}.jsonl`)
      let After = "00000000-0000-0000-0000-000000000000"
      let Count = 0
      for (;;) {
        const Rows = await Tx.execute<Record<string, unknown> & { Id: string }>(sql`
          SELECT ${sql.join(Table.Columns.map((C) => sql.identifier(C)), sql`, `)} FROM ${sql.identifier(Table.Name)}
          WHERE "TenantId" = ${TenantId} AND "Id" > ${After} ORDER BY "Id" LIMIT 5000`)
        if (!Rows.length) break
        for (const R of Rows) await Out.Write(JSON.stringify(R) + "\n")
        After = Rows[Rows.length - 1].Id
        Count += Rows.length
      }
      Manifest.Tables.push({ Name: Table.Name, Rows: Count, Sha256: await Out.Close() })
    }
  }, { isolationLevel: "repeatable read", accessMode: "read only" })
  await Archive.Finish(Manifest)
  await MarkExportReady(TenantId, ExportId)
}
```

`TENANT_TABLES` is the registry; `Table.Name` and `Table.Columns` (all columns minus the deny list, `Id` included) are from code, never from input, which is what makes `sql.identifier` safe here.

## Verify

- [ ] `[M]` An export never contains another tenant's id or any hash or token column.
- [ ] `[M]` The download link returns `404` to a user from another tenant and `410` after expiry.
- [ ] `[S]` Schema test: every table with `TenantId` is exported or excluded with a reason.
- [ ] `[S]` Manifest counts equal `COUNT(*)` per table at the snapshot.
- [ ] `[A]` A 40M-row tenant exports with flat worker memory.

## Pitfalls

- **Hand-written list of tables** → new tables missing from exports → registry plus schema test.
- **Exporting table by table in separate transactions** → order lines without their orders → one snapshot.
- **Public bucket URL for the archive** → a whole company's data on a guessable link → private, signed, expiring.

## Related

`security/personal-data.md` · `backend/files/import-export.md` · `backend/files/signed-urls-storage.md` · `backend/data/multi-tenancy.md` · `domains/saas/tenant-offboarding.md` · `backend/reliability/background-jobs.md`
