# Corporate bank payment files (payroll, suppliers, payouts)

- **Situation:** "generate the salary file for the bank", bulk supplier or merchant payouts uploaded to the corporate banking portal, ISO 20022 `pain.001` or the bank's own Excel/CSV template, host-to-host SFTP with the bank, the bank rejected 12 lines out of 900, "the file was uploaded twice", an employee's IBAN changed the day before payday, Arabic beneficiary names rejected by the bank.
- **Skip when:** a payment provider pays recipients through its API (`domains/fintech/payouts.md` covers the payout lifecycle and the idempotent API call), or salaries are paid in cash. Reading the bank's statements back: `integrations/bank-statement-formats.md`.
- **Decision:** a payment file is generated only from an approved, frozen `PaymentBatches` row whose lines each carry a unique end-to-end id (our line id, within the 35-character limit) and verified beneficiary details; generation is deterministic (same batch, same bytes, hash stored), a line can sit in only one live batch, and each line's final state comes from the bank's status report and then the statement, never from "file uploaded". Formats and statuses follow the bank's specification for the client's account; maker-checker approval, frozen lines and the one-live-batch rule are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Monthly payroll as the bank's CSV/Excel template, uploaded by hand: approval, frozen lines, IBAN check |
| Standard | `pain.001`, supplier and merchant payouts, `pain.002` status import, partial rejections, cut-offs |
| Advanced | Host-to-host SFTP with PGP, several banks and debit accounts, automatic statement matching by end-to-end id |

## Rules

### Minimum — always, never cut

- `PaymentBatches (Id, TenantId, DebitBankAccountId, Kind, Status, RequestedExecutionDate, LineCount, ControlSumMinor, Currency, FileFormat, FileHash, MessageId, CreatedBy, ApprovedBy, ApprovedAt)` and `PaymentBatchLines (Id, TenantId, BatchId, SourceType, SourceId, AmountMinor, BeneficiaryName, BeneficiaryIbanEnc, BankCode, Reference, EndToEndId, Status, RejectReason)`.
- A source item (payslip, bill, payout) is in at most one live batch: partial unique `(TenantId, SourceType, SourceId) WHERE "Status" NOT IN ('Rejected', 'Cancelled', 'Returned')` on lines (cancelling a batch sets its lines `Cancelled` in the same transaction, freeing them); a second batch with the same payslip is `409 PAYMENT_ALREADY_BATCHED`.
- Maker-checker: the creator cannot approve (`backend/workflows/approvals.md`); after approval, lines and amounts are frozen (`409 BATCH_LOCKED` on any edit), and a change means cancelling and building a new batch.
- Beneficiary details are copied from verified, cooled-down bank details at batch creation (`domains/fintech/payouts.md`); IBANs pass the ISO 13616 mod-97 check and the country length (Egypt: `EG` + 27 characters, 29 in total) → else the line is refused with `400 VALIDATION_FAILED`.
- Amounts are positive integers in minor units; the file's control sum is the integer sum converted once to the bank's decimal format (`backend/data/money.md`).
- The generated file is personal and financial data: stored encrypted, downloadable only by the payments role through a short-lived link (`backend/files/signed-urls-storage.md`), each download audited, deleted after the retention period.

### Standard — adds

- `pain.001` (CustomerCreditTransferInitiation, the version the bank asks for): `GrpHdr` with `MsgId`, `CreDtTm`, `NbOfTxs`, `CtrlSum`, `InitgPty`; one `PmtInf` per debit account and execution date with `PmtMtd` `TRF`, `ReqdExctnDt`, `Dbtr`, `DbtrAcct`; one `CdtTrfTxInf` per line with `PmtId/EndToEndId`, `Amt/InstdAmt@Ccy`, `Cdtr/Nm`, `CdtrAcct/Id/IBAN`, `RmtInf/Ustrd`. Which optional fields and agents (`CdtrAgt` BIC or local bank code) are required is the bank's implementation guide.
- `MsgId`, `PmtInfId` and `EndToEndId` are at most 35 characters: a UUID with hyphens is 36, so ids are written as 32 hex characters without hyphens.
- Characters: many banks accept only a Latin subset in names and remittance text; beneficiaries keep a bank-name field in Latin letters entered once, and the generator rejects characters outside the bank's set instead of sending `?`.
- XML is built with escaping of `&`, `<`, `>`, quotes; the generator is pure and deterministic, so re-downloading gives the same hash, and a changed hash at upload time means the file was altered.
- Execution date: the next banking day on or after the requested date in the bank's calendar, after the bank's cut-off rule (`backend/data/working-days-holidays-calendar.md`); bank weekends (Friday and Saturday in Egypt; confirm the bank's calendar) and holidays move it, and the payroll screen shows the real date.
- Status import: `pain.002` (or the bank's result file) maps group and transaction statuses to lines by `EndToEndId`; rejected lines carry the bank's reason code (account closed, invalid account, name mismatch) and go back to their source as unpaid, through the payout failure path that credits the balance once.
- Accepted is not paid: lines become `Paid` when the statement line with that end-to-end id or reference is matched (`domains/accounting/bank-reconciliation.md`); a return days later moves them to `Returned`.
- Batch statuses only move forward with conditional updates: `Draft → Approved → Generated → Submitted → Processed`, plus `Cancelled` before `Submitted`.

### Advanced — adds

- Host-to-host: files uploaded to the bank's SFTP, PGP-encrypted and signed with keys from the connection's secrets (`integrations/sftp-file-drops.md`, `integrations/per-tenant-connections-credentials.md`); acknowledgement and status files polled from the bank's outbox folder.
- Several debit accounts and banks per tenant, with the bank's format chosen per debit account.
- Same-bank versus other-bank lines split where the bank prices or routes them differently, per its guide.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Payroll officer clicks "generate" twice, or two officers build batches for the same month | Partial unique index on source items: the second batch gets `409 PAYMENT_ALREADY_BATCHED` for every line already batched |
| Employee's IBAN changed the day before payday | The new details are still in their cooling period; the batch uses the old verified details or holds the line, per tenant rule |
| IBAN `EG38 0019 …` with a wrong check digit | Line refused `400 VALIDATION_FAILED` at batch build; batch cannot be approved with invalid lines |
| Beneficiary name only in Arabic, bank accepts Latin only | Line flagged `NAME_NOT_SUPPORTED_BY_BANK`; the generator never writes `?` |
| `pain.002` rejects 12 of 900 lines (closed accounts) | 888 lines `Accepted`, 12 `Rejected` with reason; their payslips back to unpaid and visible to HR; a correction batch holds only those 12 |
| Status file names an `EndToEndId` we never sent | Recorded as an anomaly for finance; no line changes |
| Approver of tenant A opens tenant B's batch id | `404 PAYMENT_BATCH_NOT_FOUND` |
| Someone edits an amount after approval | `409 BATCH_LOCKED`; changes need cancel and rebuild with new approval |
| File edited between download and portal upload | The bank's control sum or our stored hash (host-to-host) differs → upload refused or flagged; manual-upload tenants re-check the totals the portal shows against the batch |
| Data at 100×: payroll of 25,000 employees | Lines inserted with one multi-row insert per 1,000; XML streamed line by line; status file applied as one set-based update joined on `EndToEndId` |
| Twice / parallel: the same `pain.002` imported twice | Line transitions are conditional on the current status; the second import changes nothing, refunds to balances happen once |

## Example — Standard, TypeScript

```ts
export function IbanValid(Input: string) {
  const Iban = Input.replace(/\s+/g, "").toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(Iban)) return false
  if (Iban.startsWith("EG") && Iban.length !== 29) return false
  const Moved = Iban.slice(4) + Iban.slice(0, 4)
  const Numeric = Moved.replace(/[A-Z]/g, (C) => String(C.charCodeAt(0) - 55))
  let Rest = 0
  for (const D of Numeric) Rest = (Rest * 10 + Number(D)) % 97
  return Rest === 1
}

const X = (V: string) => V.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;")
const Id35 = (Uuid: string) => Uuid.replace(/-/g, "")

export function CreditTransferTx(L: TFrozenLine, Currency: string) {
  return `<CdtTrfTxInf><PmtId><EndToEndId>${Id35(L.Id)}</EndToEndId></PmtId>`
    + `<Amt><InstdAmt Ccy="${X(Currency)}">${MinorToDecimalString(L.AmountMinor, Currency)}</InstdAmt></Amt>`
    + `<Cdtr><Nm>${X(L.BeneficiaryNameLatin)}</Nm></Cdtr><CdtrAcct><Id><IBAN>${X(L.Iban)}</IBAN></Id></CdtrAcct>`
    + `<RmtInf><Ustrd>${X(L.Reference.slice(0, 140))}</Ustrd></RmtInf></CdtTrfTxInf>`
}
```

`TFrozenLine` is read from the approved batch, with the IBAN decrypted only inside the generator; `MinorToDecimalString` is the formatter of `integrations/meta-conversions-api.md` (`125050n` → `1250.50`). The surrounding `GrpHdr` and `PmtInf` are built the same way; `CtrlSum` is `MinorToDecimalString` of the batch's `ControlSumMinor`, and `NbOfTxs` its `LineCount`, both checked against the lines before writing. The generator writes to a stream for large batches and records the file hash on the batch.

Other stacks: ISO 20022 libraries generate `pain.001` in Java, .NET and Python; validate their output against the bank's XSD and sample file before the first real run.

## Verify

- [ ] `[M]` A payslip in an approved batch cannot be added to a second batch (409).
- [ ] `[M]` The creator of a batch cannot approve it.
- [ ] `[S]` Generated XML validates against the bank's XSD; every `EndToEndId` is at most 35 characters.
- [ ] `[S]` Downloading the same approved batch twice gives files with the same hash.
- [ ] `[A]` A statement line carrying an `EndToEndId` marks that line `Paid`.

## Pitfalls

- **UUIDs with hyphens as `EndToEndId`** → the bank rejects the whole file at 36 characters → 32 hex characters.
- **Marking salaries paid when the file is uploaded** → rejected lines look paid → status report and statement.
- **Editable lines after approval** → an insider changes an IBAN after the checker looked → frozen lines, cancel and rebuild.
- **String concatenation without XML escaping** → `&` in a company name breaks the file → escape every value.

## Related

`domains/fintech/payouts.md` · `domains/hr/payroll-runs.md` · `domains/accounting/accounts-payable.md` · `integrations/bank-statement-formats.md` · `backend/workflows/approvals.md` · `security/encryption-at-rest-key-rotation.md`
