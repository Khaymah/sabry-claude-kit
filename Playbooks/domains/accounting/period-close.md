# Period close

- **Situation:** month-end or year-end close, "قفل الشهر", "قفل السنة المالية", lock a period, reopen a closed month, a late invoice dated last month, closing income and expense to retained earnings.
- **Skip when:** the app keeps no books, or the external accounting system owns the periods.
- **Decision:** fiscal periods are rows with a status (`Open`, `Closed`), and every posting checks the status of the period its `EntryDate` falls in inside the posting transaction, under a share lock on that period row; closing and reopening are audited actions by a permitted role, and a posting dated into a closed period is rejected unless the owner chose "post to the first open period" for that document type. Period length, fiscal-year start and the late-posting rule the owner stated win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Monthly lock that blocks postings into past months |
| Standard | Close checklist, reopen with reason and audit, year-end closing entry |
| Advanced | Soft close per module (sales closed, adjustments open), several companies, regulator filings tied to periods |

## Rules

### Minimum — always, never cut

- `FiscalPeriods (Id, TenantId, StartDate date, EndDate date, Status, ClosedAt, ClosedBy, Version, CloseVersion)` with no overlaps per tenant (`EXCLUDE USING gist ("TenantId" WITH =, daterange("StartDate", "EndDate", '[]') WITH &&)`; the `=` on a uuid or integer column inside a gist constraint needs `CREATE EXTENSION btree_gist` in the migration).
- Every posting finds its period by `EntryDate` and locks it `FOR SHARE` in the same transaction; closing locks it `FOR UPDATE`. A close and a posting cannot interleave.
- A posting dated into a closed period → 422 `PERIOD_CLOSED` (or the project's business-rule status). The check is in the posting service, not only in the form's date picker.
- A date with no period row → 422 `PERIOD_MISSING`; periods are created ahead (a yearly job or at fiscal-year setup), never on the fly by a posting.
- Dates are `date` values in the tenant's zone (default `Africa/Cairo`); "end of month" is the last calendar day, not 23:59 UTC.

### Standard — adds

- Close is allowed only for the oldest open period (no holes) and only when checks pass: no drafts dated in it, no unposted documents, bank reconciliation done if required, FX revaluation posted if the tenant has foreign balances (`domains/accounting/fx-revaluation.md`). Failed checks → 409 with the list.
- Reopen requires a reason and a role (`backend/auth/rbac.md`); only the latest closed period can be reopened (later ones first). Close and reopen each write an audit row (`backend/data/audit-log.md`) and a `PeriodEvents` row.
- Reports for a period record which close they came from (`CloseVersion` incremented on every close); a report generated before a reopen is marked superseded, not silently different.
- Late documents: the owner picks per document type: reject (default) or post with `EntryDate` = first day of the first open period, keeping `DocumentDate` as the original. The choice is stored, not coded.
- Year-end: a closing entry moves every Income and Expense balance to the `RetainedEarnings` mapped account, dated the last day of the year, `SourceType = 'YearClose'`, unique per year; a reopen of the last period reverses it first.

### Advanced — adds

- Module-level locks (`SalesLockedUntil`, `PurchasesLockedUntil`, `GlLockedUntil`) for soft close while accountants post adjustments.
- Filed tax periods (VAT return submitted) are a stronger lock: `FiscalPeriods.VatLocked boolean NOT NULL DEFAULT false`, set by `LockVatPeriod` below in the filing transaction (`domains/accounting/vat-return-filing-egypt.md`). A VAT-bearing document dated in a `VatLocked` period → 422 `PERIOD_VAT_FILED` (the fix is an amended return or a document in an open period); a reopen cannot cross it without an admin override and a second approver.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice dated 31 March issued on 2 April after March closed | Default 422 `PERIOD_CLOSED`; with the owner's "next open period" rule, posted on 1 April with `DocumentDate` 31 March |
| Close March while February is still open | 409: close February first |
| Reopen January while February and March are closed | 409: reopen March, then February, then January |
| Sale at 23:30 Cairo on 31 May (20:30 UTC) | Belongs to May; a period found by UTC date is a bug |
| Reversal of an entry from a closed period | Dated in the first open period; the closed period's balances stay unchanged |
| Reopen after the year-end closing entry | The closing entry is reversed in the same transaction; re-close posts a new one |
| Period rows overlap after a manual fix | Exclusion constraint rejects the insert |
| Old rows: entries already dated in periods being closed for the first time | Close runs its checks over them; drafts block, posted entries are accepted as they are |
| Data at 100×: close for a tenant with 5M lines in the month | Checks are set-based `EXISTS` queries on `(TenantId, Status, EntryDate)`; the close itself only flips a row |
| Admin of tenant A closes or reopens a period id of tenant B | Period locked with the tenant filter finds nothing → `404 PERIOD_NOT_FOUND`; no checks run, nothing changes |
| Twice / parallel: a posting into March commits while an admin closes March | Share lock vs update lock: either the posting commits first and the close sees it, or the close commits first and the posting gets 422 |
| Twice / parallel: two admins click "close" | `UPDATE … WHERE "Status" = 'Open' AND "Version" = $v`; the second gets 409 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function LockOpenPeriod(Tx: TTx, TenantId: string, EntryDate: string) {
  const Rows = await Tx.execute<{ Id: string; Status: string }>(sql`
    SELECT "Id", "Status" FROM "FiscalPeriods"
    WHERE "TenantId" = ${TenantId} AND ${EntryDate}::date BETWEEN "StartDate" AND "EndDate"
    FOR SHARE`)
  const Period = Rows[0]
  if (!Period) throw new AppError("PERIOD_MISSING", 422)
  if (Period.Status !== "Open") throw new AppError("PERIOD_CLOSED", 422, { PeriodId: Period.Id })
  return Period.Id
}

export async function ClosePeriod(Tx: TTx, TenantId: string, PeriodId: string, Version: number, UserId: string) {
  const [Locked] = await Tx.select({ Id: FiscalPeriods.Id }).from(FiscalPeriods).where(and(eq(FiscalPeriods.TenantId, TenantId), eq(FiscalPeriods.Id, PeriodId))).for("update")
  if (!Locked) throw new AppError("PERIOD_NOT_FOUND", 404)
  const Blocking = await CloseChecks(Tx, TenantId, PeriodId)
  if (Blocking.length) throw new AppError("PERIOD_CLOSE_BLOCKED", 409, { Blocking })
  const [Row] = await Tx.update(FiscalPeriods)
    .set({ Status: "Closed", ClosedAt: new Date(), ClosedBy: UserId, Version: sql`${FiscalPeriods.Version} + 1`, CloseVersion: sql`${FiscalPeriods.CloseVersion} + 1` })
    .where(and(eq(FiscalPeriods.TenantId, TenantId), eq(FiscalPeriods.Id, PeriodId), eq(FiscalPeriods.Status, "Open"), eq(FiscalPeriods.Version, Version),
      sql`NOT EXISTS (SELECT 1 FROM "FiscalPeriods" P WHERE P."TenantId" = ${TenantId} AND P."Status" = 'Open' AND P."EndDate" < "FiscalPeriods"."StartDate")`))
    .returning({ Id: FiscalPeriods.Id })
  if (!Row) throw new AppError("PERIOD_CLOSE_CONFLICT", 409)
  await WriteAudit(Tx, { TenantId, ActorId: UserId, Action: "PeriodClose", EntityType: "FiscalPeriod", EntityId: PeriodId, Changes: null })
}
```

```ts
export async function LockVatPeriod(Tx: TTx, TenantId: string, PeriodStart: string, PeriodEnd: string) {
  await Tx.execute(sql`
    UPDATE "FiscalPeriods" SET "VatLocked" = true, "Version" = "Version" + 1
    WHERE "TenantId" = ${TenantId} AND "StartDate" <= ${PeriodEnd}::date AND "EndDate" >= ${PeriodStart}::date AND NOT "VatLocked"`)
}
```

`ClosePeriod` locks the period `FOR UPDATE` before `CloseChecks`, so in-flight postings holding `FOR SHARE` finish first and new ones wait, then see `Closed`.

## Verify

- [ ] `[M]` Posting with a date in a closed period fails through every path (API, job, import).
- [ ] `[M]` A date at 23:30 Cairo on the last day lands in that month.
- [ ] `[S]` Parallel test: 50 postings into March while closing March; each posting is either in the closed totals or rejected, none slips in after.
- [ ] `[S]` Reopen without a reason or role is rejected; with them, an audit row exists.
- [ ] `[A]` A period with a filed VAT return cannot be reopened by one person.

## Pitfalls

- **Lock checked only in the UI date picker** → imports and jobs post into closed months → check in the posting service.
- **Close by date comparison in app memory** → race with in-flight postings → row locks on the period.
- **Reopen without audit** → filed figures change with no trace → reason, role, audit row.

## Related

`domains/accounting/general-ledger.md` · `domains/accounting/journal-entries.md` · `domains/accounting/trial-balance-reports.md` · `backend/data/time-zones.md` · `backend/data/audit-log.md` · `backend/data/concurrency.md`
