# Report snapshots

- **Situation:** "freeze the monthly report", the board pack or month-end KPI pack, "the number in last month's PDF changed", publishing official figures to a client or partner, comparing what was published with today's numbers, correcting a published report.
- **Skip when:** every report is live and nobody relies on a number after seeing it; the general ledger already freezes accounting periods (`domains/accounting/period-close.md`) and the report reads only closed periods from it.
- **Decision:** a snapshot is an immutable header row plus result rows (`ReportSnapshots`, `ReportSnapshotRows`) holding the report key, metric version, validated parameters, the scope it was computed for, `AsOf` and a content hash; it is built by a job with one `INSERT … SELECT` inside a `REPEATABLE READ` transaction, is never updated after it is `Ready`, and a correction is a new revision that points to the one it supersedes, with a reason. A viewer sees a snapshot only when they hold the report permission and their current scope covers the snapshot's scope. Names and statuses are defaults when the project has none; immutability, the scope check and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A monthly pack frozen as rows, read back instead of recomputed |
| Standard | Revisions with reasons, diffs, exports tied to a revision, quality gates |
| Advanced | Stored detail rows for drill-down, tamper evidence, legal retention |

## Rules

### Minimum — always, never cut

- Header: `Id, TenantId, ReportKey, MetricVersion, Params jsonb, ParamsHash, ScopeKind, ScopeBranchIds uuid[], PeriodStart, PeriodEnd, AsOf, Revision, SupersedesId, SupersededAt, Reason, Status, ContentHash, CreatedBy, CreatedAt`.
- Rows store values exactly as computed (`bigint` minor units with currency, counts) and the labels as they were (branch and product names at snapshot time).
- The rows are written by one `INSERT … SELECT` from the report's own metric query (`backend/reporting/report-definitions.md`), so they never pass through app memory and read one consistent state.
- `Status` goes `Building` → `Ready` or `Failed`; readers select `Ready` only. The application role has no `UPDATE` or `DELETE` on `ReportSnapshotRows` (`REVOKE`); only the build job's role inserts, and only the sweeper's role deletes rows of `Failed` builds.
- Reading a snapshot checks tenant, report permission, and that the caller's scope contains `ScopeBranchIds` (all-branch snapshots need all-branch scope); otherwise `404 SNAPSHOT_NOT_FOUND`.
- A published number is quoted by `SnapshotId` and `Revision`; PDFs and exports carry both and the `ContentHash`.

### Standard — adds

- One build at a time per `(TenantId, ReportKey, ParamsHash)`: a partial unique index `WHERE "Status" = 'Building'`; a second request returns the running build's id.
- One current revision per `(TenantId, ReportKey, ParamsHash)`: a partial unique index `WHERE "SupersededAt" IS NULL AND "Status" = 'Ready'`; publishing a revision sets the previous one's `SupersededAt` in the same transaction.
- A revision needs a reason and the `Reports.Republish` permission, writes an audit row (`backend/data/audit-log.md`), and the screen shows the diff per row against the superseded revision.
- A build runs only after the dataset's blocking quality checks pass (`backend/reporting/data-quality-checks.md`); otherwise it waits as `HeldByDataQuality`.
- A sweeper marks `Building` rows older than 30 minutes `Failed` and deletes their partial rows.
- A drift check compares each current snapshot of the last 3 months with the live report and lists differences for review; it never republishes on its own.

### Advanced — adds

- Detail rows (the orders behind each cell) are stored for closed periods, so drill-down reads them (`backend/reporting/drill-down.md`).
- `ContentHash` of each revision includes the previous revision's hash (`sha256`), making silent edits detectable.
- Retention follows the owner's accountant or lawyer (a dated row in `SystemSettings`); purge only through `backend/data/data-retention.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| An admin back-dates an order into a published month | The snapshot is unchanged; the drift check lists the difference; a revision is published only by a person with a reason |
| Two "publish March" clicks at the same moment | The `Building` partial unique index lets one insert win; the other returns the same snapshot id |
| Worker crashes halfway through the build | The build's transaction rolls back, status stays `Building` and is never served; the sweeper marks it `Failed`; a new build starts clean |
| Branch renamed after publishing | The snapshot shows the name it was published with |
| Metric changed to `NetSales.v2` | Old snapshots keep `v1` and say so; comparing a `v1` snapshot with live `v2` shows "definition changed" |
| Branch manager opens the company-wide snapshot, or any user opens another tenant's snapshot id | `404 SNAPSHOT_NOT_FOUND` in both cases |
| Correction after the PDF was sent | Revision 2 with a reason; the PDF's revision 1 stays readable and its hash still verifies |
| Old rows: reports published before snapshots existed | Not reconstructed from today's data; the first snapshot is the next period, or a backfill labelled "rebuilt on <date>" |
| Data at 100×: a snapshot of 200k rows | One `INSERT … SELECT` from the metric query; pages read by keyset on `(SnapshotId, RowNo)` |
| Twice / parallel: a revision published while someone reads the current one | The reader's request finishes on the revision it opened; the next read gets the new one; both are complete |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RequestSnapshot(TenantId: string, UserId: string, Report: TSnapshotReport, Params: TReportParams, Scope: TScope) {
  const ParamsHash = HashJson(Params)
  return db.transaction(async (Tx) => {
    const [Header] = await Tx.insert(ReportSnapshots).values({
      TenantId, ReportKey: Report.Key, MetricVersion: Report.MetricVersion, Params, ParamsHash,
      ScopeKind: Scope.All ? "All" : "Branches", ScopeBranchIds: Scope.All ? [] : [...Scope.BranchIds].sort(),
      PeriodStart: Params.From, PeriodEnd: Params.To, Status: "Building", CreatedBy: UserId,
    }).onConflictDoNothing({ target: [ReportSnapshots.TenantId, ReportSnapshots.ReportKey, ReportSnapshots.ParamsHash], where: sql`"Status" = 'Building'` })
      .returning({ Id: ReportSnapshots.Id })
    if (!Header) return { Id: await RunningBuildId(Tx, TenantId, Report.Key, ParamsHash), Started: false }
    await Enqueue(Tx, TenantId, "BuildSnapshot", { SnapshotId: Header.Id })
    return { Id: Header.Id, Started: true }
  })
}

export async function RunSnapshotBuild(TenantId: string, SnapshotId: string) {
  await db.transaction(async (Tx) => {
    const [S] = await Tx.select().from(ReportSnapshots)
      .where(and(eq(ReportSnapshots.TenantId, TenantId), eq(ReportSnapshots.Id, SnapshotId), eq(ReportSnapshots.Status, "Building"))).for("update")
    if (!S) return
    const Report = SnapshotReports[S.ReportKey]
    await Tx.execute(sql`INSERT INTO "ReportSnapshotRows" ("SnapshotId", "RowNo", "Dimensions", "Values")
      SELECT ${S.Id}::uuid, row_number() OVER (ORDER BY Q."SortKey"), Q."Dimensions", Q."Values"
      FROM (${Report.Query(TenantId, S.Params, ScopeOf(S))}) Q`)
    const [Sum] = await Tx.execute<{ Hash: string }>(sql`
      SELECT md5(string_agg("Dimensions"::text || "Values"::text, '|' ORDER BY "RowNo")) AS "Hash"
      FROM "ReportSnapshotRows" WHERE "SnapshotId" = ${S.Id}`)
    await Tx.update(ReportSnapshots).set({ Status: "Ready", AsOf: sql`now()`, ContentHash: Sum.Hash })
      .where(and(eq(ReportSnapshots.TenantId, TenantId), eq(ReportSnapshots.Id, S.Id)))
  }, { isolationLevel: "repeatable read" })
}
```

The header and its job are written in one transaction through the outbox (`Enqueue`), so a build exists if and only if its header does. `TScope` is the one from `backend/auth/scoped-access.md`. The job payload holds only the id; the scope is rebuilt from the stored header (`ScopeOf`), never from the payload. `Report.Query` is the report's metric query returning `Dimensions jsonb`, `Values jsonb` (money as text minor units) and a `SortKey`, with the tenant and scope inside it. `md5` here detects change, not tampering; the Advanced chain uses `sha256`. Publishing a revision, setting the old one's `SupersededAt` and the audit row run in one transaction.

Other stacks: the same two tables in any SQL database; in a warehouse, snapshot tables written only by the build job's role.

## Verify

- [ ] `[M]` After publishing, changing a source order leaves the snapshot rows and hash unchanged.
- [ ] `[M]` `UPDATE "ReportSnapshotRows"` as the app role fails with a permission error.
- [ ] `[M]` A branch manager gets `404` for a company-wide snapshot.
- [ ] `[S]` A revision keeps the old one readable and shows the diff.
- [ ] `[A]` Editing a stored row by hand breaks the hash chain check.

## Pitfalls

- **"Freezing" by caching the live query** → the cache expires and the published number moves → stored rows.
- **Overwriting the snapshot on correction** → the sent PDF no longer matches anything → revisions.
- **Labels joined live** → renamed branches rewrite history → labels stored with the rows.
- **Snapshot readable by anyone with the report permission** → a branch manager sees company figures → scope containment check.

## Related

`backend/reporting/report-definitions.md` · `backend/reporting/scheduled-reports.md` · `backend/reporting/data-quality-checks.md` · `backend/reporting/drill-down.md` · `domains/accounting/period-close.md` · `backend/data/audit-log.md`
