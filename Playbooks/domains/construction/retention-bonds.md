# Retention and bank guarantees

- **Situation:** retention money held on certificates (المحتجز / ضمان الاعمال) on both sides, releasing it at provisional and final handover (الاستلام الابتدائي والنهائي), replacing cash retention with a bond; bank letters of guarantee (خطابات الضمان): bid bond (ابتدائي), performance (نهائي), advance payment and retention guarantees, expiry, extension (مد), reduction (تخفيض), calling (تسييل); "الضمان هيخلص الاسبوع الجاي".
- **Skip when:** contracts carry no retention and no guarantees; a single deposit on a lease is `domains/real-estate/rent-collection.md`.
- **Decision:** retention is a per-contract ledger of append-only movements (withheld from each approved certificate, released, forfeited), and a release document can never exceed the held balance minus releases already in progress, checked under a lock on the work contract; each bank guarantee is a register row whose amount and expiry change only through dated amendment rows, with a stored "act-by" date one working day before expiry that drives reminders and the last day to call it. Stages, percentages, reminder offsets and codes the owner or contract states win over these defaults; the balance check, the tenant filter and integer money are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Retention tracked per contract, guarantees listed with expiry dates |
| Standard | Releases by stage with approval, guarantee amendments, reminders, advance-guarantee reductions |
| Advanced | Bank facility limits and cash margins for issued guarantees, retention bonds, many banks and currencies |

## Rules

### Minimum — always, never cut

- `RetentionMovements (TenantId, WorkContractId, Kind, AmountMinor, ClaimId, ReleaseId, OccurredOn date, SourceKey)`; `Kind` in `Withheld`, `Released`, `Forfeited`, `Opening`; `AmountMinor > 0`; unique `(TenantId, SourceKey)` so one certificate withholds once. The held balance is `Withheld + Opening − Released − Forfeited`, never a typed number.
- `Withheld` rows are written by posting an approved certificate (`domains/construction/subcontractor-progress-claims.md`, `domains/construction/progress-invoices-certificates.md`), never by hand.
- `RetentionReleases (TenantId, WorkContractId, Stage, AmountMinor, Status, Reason, RequestedBy, ApprovedBy)`; `Stage` in `Provisional`, `Final`, `AgainstBond`, `Other`; `Status` `Draft → Approved → Posted` or `Cancelled`.
- A release is created and approved only with the work contract row locked; `AmountMinor` ≤ held balance − sum of releases in `Draft` or `Approved`; above it → `409 RETENTION_EXCEEDS_HELD` with the available amount.
- `Guarantees (TenantId, WorkContractId, Direction, Kind, BankCode, Number, Currency, AmountMinor, IssueDate, ExpiryDate, ActByDate, Status, Version)`; `Direction` `Received` (from a subcontractor or supplier) or `Issued` (ours, to a client); `Kind` in `BidBond`, `Performance`, `AdvancePayment`, `Retention`; unique `(TenantId, BankCode, Number)` → `409 GUARANTEE_DUPLICATE`.
- Every read and write filters `TenantId`; guarantee scans and copies are private attachments (`backend/data/attachments-model.md`).

### Standard — adds

- Amendments are rows `GuaranteeAmendments (TenantId, GuaranteeId, Kind, NewAmountMinor, NewExpiryDate, EffectiveOn, LetterRef)`, `Kind` in `Extend`, `Reduce`, `Increase`; applying one updates the register row's amount, expiry and `ActByDate` in the same transaction, guarded by `Version`.
- `ActByDate` = the last working day strictly before `ExpiryDate` on the bank's calendar (`backend/data/working-days-holidays-calendar.md`); reminders fire at the owner's offsets (default 60, 30, 14 and 3 days before `ActByDate`), each once (unique per guarantee and offset).
- A received guarantee whose obligation is still open on `ActByDate` without an extension letter is escalated for a call decision; calling (`Called`) needs the `guarantees.call` permission and a recorded letter reference, and is refused after `ExpiryDate` → `409 GUARANTEE_EXPIRED`.
- An advance-payment guarantee may be reduced to the advance not yet recovered; a reduction below `AdvanceMinor − RecoveredCum` → `409 GUARANTEE_REDUCTION_EXCEEDS`.
- Release by stage follows the contract (commonly half at provisional handover and half after the defects liability period); before a payable release, open back-charges and defects remedied at our cost are deducted as `Forfeited` rows with an approver and reason.
- Posting: a payable release debits `RetentionPayable` and credits Payables; a receivable release debits Receivables and credits `RetentionReceivable` and is invoiced if the accountant requires (`domains/accounting/general-ledger.md`).
- Percentages for bid, performance and retention under public-procurement rules are dated rows confirmed with the owner's lawyer; private contracts state their own.

### Advanced — adds

- Issued guarantees draw on a bank facility limit; issuing above the remaining limit is refused; the cash margin (غطاء نقدي) is restricted cash per guarantee, released with it.
- Cash retention released against a retention bond requires the bond amount ≥ the release and the bond expiry after the end of the defects period.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Held 500,000.00; provisional release of 250,000.00 approved; a new request for 300,000.00 | `409 RETENTION_EXCEEDS_HELD` with 250,000.00 available |
| Two draft releases of 200,000.00 each against 300,000.00 held | The second counts the first draft: `409 RETENTION_EXCEEDS_HELD`; available 100,000.00 |
| Held 250,000.00 after the provisional release; we repaired the subcontractor's defects for 40,000.00 | `Forfeited` row of 40,000.00 with approver and reason; the final release is at most 210,000.00 |
| Guarantee expires Saturday 2026-08-15, the Thursday before is a holiday | `ActByDate` is Wednesday 2026-08-12; reminders count back from it |
| Advance guarantee 1,000,000.00, 600,000.00 recovered; reduction to 300,000.00 asked | `409 GUARANTEE_REDUCTION_EXCEEDS`; 400,000.00 is the minimum |
| Call recorded the day after expiry | `409 GUARANTEE_EXPIRED` |
| Same guarantee typed again with spaces in the number | Number normalised (digits and letters only); `409 GUARANTEE_DUPLICATE` with the existing id |
| Contract migrated with a retention balance only | One `Opening` movement with `SourceKey` `opening:<ContractId>`; releases work against it |
| Data at 100×: 8,000 guarantees across 12 banks | Expiry dashboard on index `(TenantId, Status, ActByDate)`; reminder job pages by id |
| User of tenant B requests tenant A's guarantee or release id | Tenant filter finds nothing: `404 GUARANTEE_NOT_FOUND` / `404 RELEASE_NOT_FOUND` |
| Twice / parallel: two users approve releases on one contract at the same moment | Both lock the work contract row; the second re-reads the balance and gets `409 RETENTION_EXCEEDS_HELD` if it no longer fits |
| Twice / parallel: the certificate posting job retried | Unique `(TenantId, SourceKey)`: one `Withheld` movement |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RequestRetentionRelease(TenantId: string, WorkContractId: string, Stage: string, AmountMinor: bigint, UserId: string) {
  if (AmountMinor <= 0n || AmountMinor > 10n ** 15n) throw new AppError("VALIDATION_FAILED", 400, { Field: "AmountMinor" })
  return db.transaction(async (Tx) => {
    const [Contract] = await Tx.select({ Id: WorkContracts.Id }).from(WorkContracts)
      .where(and(eq(WorkContracts.TenantId, TenantId), eq(WorkContracts.Id, WorkContractId))).for("update")
    if (!Contract) throw new AppError("WORK_CONTRACT_NOT_FOUND", 404)
    const [Row] = await Tx.execute<{ Held: string; Pending: string }>(sql`
      SELECT
        (SELECT coalesce(sum(CASE WHEN "Kind" IN ('Withheld', 'Opening') THEN "AmountMinor" ELSE -"AmountMinor" END), 0)
           FROM "RetentionMovements" WHERE "TenantId" = ${TenantId} AND "WorkContractId" = ${WorkContractId}) AS "Held",
        (SELECT coalesce(sum("AmountMinor"), 0) FROM "RetentionReleases"
           WHERE "TenantId" = ${TenantId} AND "WorkContractId" = ${WorkContractId} AND "Status" IN ('Draft', 'Approved')) AS "Pending"`).then((R) => R.rows)
    const Available = BigInt(Row.Held) - BigInt(Row.Pending)
    if (AmountMinor > Available) throw new AppError("RETENTION_EXCEEDS_HELD", 409, { AvailableMinor: String(Available) })
    const [Release] = await Tx.insert(RetentionReleases).values({ TenantId, WorkContractId, Stage, AmountMinor, Status: "Draft", RequestedBy: UserId }).returning()
    return Release
  })
}
```

Approval runs the same balance check under the same lock before `Approved`, because a draft created before a forfeiture may no longer fit. Sums come back from Postgres as strings and are turned into `BigInt`, never `Number`. On `postgres-js`, `Tx.execute` returns the rows array directly.

## Verify

- [ ] `[M]` Held balance equals the sum of movements for 10 random contracts; no stored balance column disagrees.
- [ ] `[M]` 10 parallel release requests against one contract never exceed the held balance.
- [ ] `[S]` `ActByDate` skips weekends and holidays; each reminder offset fires once.
- [ ] `[S]` Calling an expired guarantee and over-reducing an advance guarantee are refused.
- [ ] `[A]` Issuing a guarantee above the bank facility's remaining limit is refused.

## Pitfalls

- **Retention as a percentage recomputed on read** → releases and forfeitures cannot be explained → movement ledger.
- **Reminders on the expiry date itself** → the bank is closed that day and the call is lost → working-day `ActByDate`.
- **Overwriting the guarantee amount on reduction** → no trail of letters → amendment rows.

## Related

`domains/construction/subcontractor-progress-claims.md` · `domains/construction/progress-invoices-certificates.md` · `backend/data/working-days-holidays-calendar.md` · `backend/workflows/reminders-escalations.md` · `backend/data/concurrency.md` · `domains/accounting/general-ledger.md`