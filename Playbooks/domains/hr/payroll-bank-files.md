# Payroll bank files and salary payment

- **Situation:** paying salaries by bank transfer file (the bank's payroll upload format), employees at several banks, payroll cards, mobile wallets or cash, an employee's IBAN changed, rows rejected by the bank, re-paying them, marking the run paid, "ملف البنك", "المرتب رجع من البنك", "الموظف غير رقم الحساب يوم القبض".
- **Skip when:** a payroll bureau or the bank's own payroll service pays from our approved figures and returns statuses we only store; payouts to merchants or drivers: `domains/fintech/payouts.md`.
- **Decision:** payment files are generated only from a `Locked` run (`domains/hr/payroll-runs.md`) as `PaymentBatches` per bank and run version with one `PaymentLines` row per payslip, each line snapshotting the account it pays to and the net amount; a payslip has at most one live (not rejected) line, enforced by a partial unique index, so regenerating or retrying never pays twice; rejected lines are re-paid in a new repayment batch after the account is fixed; the bank format is a versioned adapter per bank whose header totals must equal the sum of the lines and the run's net for that bank; account changes are approved, audited and take effect only after a cooling-off period. Formats, cooling-off days and codes are defaults when the project has none; the bank's specification and the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One bank, one file per run, marked paid by hand |
| Standard | Several banks and payment methods, account change control, rejections and repayments, maker-checker release |
| Advanced | Host-to-host or API payment with status callbacks, payroll cards, reconciliation with the bank statement |

## Rules

### Minimum — always, never cut

- Generating a file for a run that is not `Locked` → `409 PAYROLL_STATE_CONFLICT`; the file is built from stored payslip nets, never recalculated.
- `PaymentLines (TenantId, BatchId, PayslipId, EmploymentId, Method, AccountSnapshotEncrypted, AccountLast4, AmountMinor, Status)` with a partial unique index `(TenantId, PayslipId) WHERE "Status" <> 'Rejected'`: one live payment per payslip.
- `PaymentBatches` unique `(TenantId, RunId, RunVersion, BankCode) WHERE "BatchKind" = 'Regular'`; regenerating returns the stored file (same `Sha256`), never a new one with new references. `Repayment` batches are many per run, keyed by the request's idempotency key. A payslip with net zero gets no line.
- Control totals: header line count and total = the batch's lines = the run's net for that bank; any mismatch fails generation with `409 BANK_FILE_TOTAL_MISMATCH` (default code) and no file is stored.
- Account numbers are encrypted (`security/personal-data.md`), shown masked (last 4), never logged, never in URLs, error messages or notifications. Files live in private storage, downloaded through a short-lived signed URL after a `Payroll.Pay` check, each download audited; never emailed as an attachment.
- IBAN validated at the edge by the shared `ValidIban` below (this file owns it): length from the country table (`EG` 29 characters), then the ISO 13616 mod-97 check → else `400 VALIDATION_FAILED`, never echoing the value. An unknown country is rejected, not passed.
- Tenant filter in every query, UPDATE and DELETE; another tenant's run, batch or line id → `404`.

### Standard — adds

- `EmployeePaymentAccounts (TenantId, EmploymentId, Method, BankCode, IbanEncrypted, IbanHash, Last4, HolderName, Status, ApprovedBy, ActiveFrom)`: a change by the employee (`domains/hr/employee-self-service.md`) or HR is `Pending` until approved by HR payroll (not the requester), then active from approval + cooling-off (default 3 working days, `backend/data/working-days-holidays-calendar.md`); the old account keeps paying meanwhile; the employee is notified on the old and new channels.
- The same `IbanHash` on two employees of the tenant is flagged for review before approval (a common fraud signal).
- Each bank has a format adapter with a version (`CIB-v3`, `NBE-v2`): fixed-width or CSV per the bank's specification, Latin or Arabic name fields as the bank requires, every text field stripped of the delimiter, quotes and leading `=+-@` (`security/csv-formula-injection.md`), amounts in the unit the spec states.
- Maker-checker: one user with `Payroll.Pay` generates, a different one releases (uploads or marks uploaded); generation and release are audited (`backend/data/audit-log.md`).
- Lines are `Generated` until the checker releases the batch, then `Sent`. Bank results (return file or manual entry) set lines `Paid` or `Rejected` with the reason by conditional update `WHERE "Status" = 'Sent'`; a line no longer `Sent` → `409 PAYMENT_STATE_CONFLICT` with its current status. The run moves `Locked → Paid` (`domains/hr/payroll-runs.md`) when every line is `Paid`.
- A rejected line is re-paid in a `Repayment` batch only after its account was corrected and approved; cash and wallet lines follow the same states, cash with a signed receipt per line.

### Advanced — adds

- API payment (host-to-host): the outbox calls the bank after commit with the line id as idempotency reference; webhooks verified and deduplicated (`security/incoming-webhook-verification.md`).
- Reconciliation of `Paid` lines with the bank statement (`domains/fintech/reconciliation.md`); the accounting journal clears salaries payable per bank.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Generate clicked for a run that is `Approved` but not `Locked` | `409 PAYROLL_STATE_CONFLICT` |
| Generate clicked twice, or the job retried after a crash | Same batch row and stored file with the same `Sha256`; no second file |
| Employee changes IBAN the day before payday | Change `Pending` or cooling off; this file pays the old account; the line snapshot shows which |
| Two employees submit the same IBAN | Second change flagged for review before approval |
| Bank rejects 12 of 3,000 lines (closed accounts) | Those lines `Rejected` with reasons; the run stays `Locked`, not `Paid`; a repayment batch for those 12 after their accounts are fixed |
| Bank return file replayed, or a line marked paid twice | Conditional update from `Sent`: the second gets `409 PAYMENT_STATE_CONFLICT`; nothing paid twice |
| Repayment batch generated while the original line is still `Sent` | Partial unique index on live lines → `409 PAYMENT_ALREADY_LIVE` |
| Employee name contains `=HYPERLINK(` or the delimiter | Stripped by the adapter; the file parses with the right column count |
| IBAN `EG380019000500000000263180002` with one digit changed | Mod-97 fails → `400 VALIDATION_FAILED` |
| Payroll clerk of tenant A requests the download URL of tenant B's batch | `404`; no URL minted |
| Run net 4,100,000.00 for bank X, lines sum to 4,099,999.99 | `409 BANK_FILE_TOTAL_MISMATCH`; no batch or file stored |
| Data at 100×: 50,000 employees, one run, four banks | Lines written by multi-row inserts per chunk of 1,000; files streamed to storage (`quality/performance/file-io-streaming.md`), never built in memory as one string; lines read by index `(TenantId, BatchId)` |
| Twice / parallel: two clerks generate files for the same run and bank at once | Unique batch key: one batch; the other request returns it |

## Example — Standard, Bun + Hono + Drizzle

```ts
const IBAN_LENGTH: Record<string, number> = { EG: 29, SA: 24, AE: 23, KW: 30, QA: 29, BH: 22, OM: 23 }

export function ValidIban(Raw: string) {
  const Iban = Raw.replace(/\s+/g, "").toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{1,30}$/.test(Iban) || IBAN_LENGTH[Iban.slice(0, 2)] !== Iban.length) return false
  const Moved = Iban.slice(4) + Iban.slice(0, 4)
  let Rem = 0
  for (const Ch of Moved) {
    const Digits = Ch >= "A" ? String(Ch.charCodeAt(0) - 55) : Ch
    for (const D of Digits) Rem = (Rem * 10 + Number(D)) % 97
  }
  return Rem === 1
}

export async function CreateBatch(Tx: TTx, TenantId: string, Run: TLockedRun, BankCode: string, Lines: TPaymentLine[]) {
  const Total = Lines.reduce((S, L) => S + L.AmountMinor, 0n)
  if (Total !== Run.NetByBank[BankCode]) throw new AppError("BANK_FILE_TOTAL_MISMATCH", 409, { BankCode })
  const [Batch] = await Tx.insert(PaymentBatches).values({ TenantId, RunId: Run.Id, RunVersion: Run.Version, BankCode, BatchKind: "Regular",
    LineCount: Lines.length, TotalMinor: Total, Status: "Generated" }).onConflictDoNothing().returning()
  if (!Batch) return ExistingBatch(Tx, TenantId, Run, BankCode)
  for (const Chunk of ChunkOf(Lines, 1_000)) await Tx.insert(PaymentLines).values(Chunk.map((L) => ({ ...L, TenantId, BatchId: Batch.Id, Status: "Generated" })))
  await Enqueue(Tx, TenantId, "RenderBankFile", { BatchId: Batch.Id }, `BankFile:${Batch.Id}`)
  return Batch
}
```

`Lines` holds only payslips with net above zero, built from the locked payslips and the account active on the run's pay date. A unique violation on `PaymentLines` (a payslip already live in another batch) rolls back the batch with `409 PAYMENT_ALREADY_LIVE`; the error mapper reads the PostgreSQL code from `err.cause?.code ?? err.code` (drizzle 0.44+ wraps driver errors) and never logs the raw error, whose message carries the bound IBAN values. `RenderBankFile` streams the adapter's output to private storage and stores its `Sha256`; a re-run writes the identical file.

## Verify

- [ ] `[M]` A payslip can never have two live payment lines (database test).
- [ ] `[M]` No log line or error contains an IBAN (log scan in tests, `security/log-scrubbing-pii.md`).
- [ ] `[S]` An IBAN change inside the cooling-off period does not appear in the next file.
- [ ] `[S]` The same user cannot generate and release one batch.
- [ ] `[A]` A replayed bank callback marks a line paid once.

## Pitfalls

- **File built from current employee accounts at download time** → a change after generation pays a different account than recorded → snapshot on the line.
- **Regenerating the whole file after rejections** → everyone paid twice → repayment batch for rejected lines only.
- **IBAN changes applied instantly from self-service** → salary diverted by a stolen session → approval, cooling-off, notifications.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/payslips.md` · `domains/hr/employee-self-service.md` · `security/personal-data.md` · `security/csv-formula-injection.md` · `domains/fintech/reconciliation.md`
