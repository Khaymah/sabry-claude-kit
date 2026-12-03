# Bank statement file formats

- **Situation:** importing bank statements in MT940, CAMT.053 (ISO 20022 XML) or the bank portal's Excel/CSV export, "كشف حساب البنك بيطلع الأرقام غلط", CIB / NBE / Banque Misr exports with different columns, a statement split into several messages, reversed entries, batch credits that hide 200 customer transfers in one line, an Excel file whose layout changed last month.
- **Skip when:** matching imported lines to our ledger, groups and the reconciliation report: `domains/accounting/bank-reconciliation.md` (this file ends where its `BankStatementLines` begins). Gateway settlement reports: `domains/fintech/reconciliation.md`. Generic CSV decoding: `backend/files/csv-edge-cases.md`.
- **Decision:** each bank account names its format and layout (`MT940`, `CAMT053`, or a versioned bank CSV/Excel layout); one pure parser per format turns the file into normalised lines (signed minor units, value and booking dates, bank reference, end-to-end id, raw text), and the import is accepted only when the file's account equals the configured account, opening plus lines equals closing per currency, and the statement sequence continues the previous one; anything else rejects the whole file. Layout names and codes are defaults when the project has none; the bank's own specification for the account wins; the account check and balance check are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One bank, one Excel/CSV layout uploaded by hand: layout fingerprint, balance check, account check |
| Standard | MT940 or CAMT.053, several banks, multi-part statements, reversals, batch entries, sequence continuity |
| Advanced | Daily automated feeds (SFTP or bank API), intraday CAMT.052 and CAMT.054 notifications, per-bank parser test suites |

## Rules

### Minimum — always, never cut

- The parser is chosen from the bank account's configured format and layout, never guessed from the file; the file must also match the layout's fingerprint (expected header row folded with `NameKeyV2`, or the XML namespace), else `422 STATEMENT_LAYOUT_UNKNOWN`.
- The account in the file (`:25:` in MT940, `Acct/Id/IBAN` in CAMT, the account number cell in an export) must equal the configured account → else `422 STATEMENT_ACCOUNT_MISMATCH`, nothing imported. This stops a file landing in another account or tenant.
- Amounts become signed integer minor units from the bank's view converted once to ours (credit to us positive), using the account currency's exponent (`backend/data/money.md`); a currency in the file different from the account's is rejected.
- Opening balance + sum of booked lines = closing balance, per currency, or the file is rejected with the difference (`422 STATEMENT_UNBALANCED`).
- Dates are parsed with the layout's stated format (`DD/MM/YYYY` for most Egyptian exports, `YYMMDD` in MT940, ISO in CAMT), never by a library's guess; Excel serial dates are converted from the 1900 system explicitly.
- The raw file is stored (hash, size, uploader, bank account) before parsing, with the import keyed by `(TenantId, BankAccountId, FileHash)` (`backend/files/idempotent-imports.md`).

### Standard — adds

- **MT940:** fields `:20:` reference, `:25:` account, `:28C:` statement/sequence number, `:60F:`/`:60M:` opening (first or intermediate), `:61:` line, `:86:` narrative, `:62F:`/`:62M:` closing, `:64:` available balance. A `:61:` carries value date `YYMMDD`, optional entry date `MMDD`, mark `C`/`D` or reversal `RC`/`RD`, amount with a comma decimal, transaction type (`N`, `F` or `S` + 3 characters), the account owner's reference (`NONREF` when none) and `//` bank reference. Narrative structure in `:86:` is bank-specific: parse known sub-fields per bank, keep the rest raw. A statement split across messages (`:60M:` … `:62M:`) is joined before the balance check.
- MT940 uses the SWIFT character set: Arabic names arrive transliterated or as `?`; matching uses references, never names.
- **CAMT.053:** the namespace gives the version (`camt.053.001.02` and later); balances by `Bal/Tp/CdOrPrtry/Cd` (`OPBD` opening, `CLBD` closing); entries `Ntry` with `Amt@Ccy`, `CdtDbtInd` (`CRDT`/`DBIT`), `RvslInd`, `Sts` (a plain value in older versions, `Sts/Cd` in newer), `BookgDt` and `ValDt` (`Dt` or `DtTm`), `AcctSvcrRef`; details in `NtryDtls/TxDtls` (`Refs/EndToEndId`, `RmtInf/Ustrd`, related parties). Only `BOOK` entries are lines; `PDNG` is ignored until booked.
- Batch entries: one `Ntry` with many `TxDtls` (or an MT940 line with a batch count) is stored as one statement line plus child details whose sum must equal the entry; matching can then use the details (`domains/accounting/bank-reconciliation.md`).
- Reversals (`RC`/`RD`, `RvslInd=true`) are their own lines with the reversing sign, never deletions of the original.
- Continuity: the opening balance equals the previous statement's closing for that account, and `:28C:` / `ElctrncSeqNb` follows the last one; a gap is accepted but raises `StatementGap` for finance.
- Dedupe identity: the bank's reference (`AcctSvcrRef`, `//` bank reference) when the bank fills it; otherwise the `RowHash` and `Occurrence` of `domains/accounting/bank-reconciliation.md`.
- XML is parsed with DTDs and external entities disabled and a size cap (`security/xml-xxe.md`); large files are streamed.
- Bank Excel/CSV layouts are versioned rows (`BankLayouts (Bank, Version, Fingerprint, Columns, DateFormat, DecimalSeparator, SignRule)`); a portal change becomes a new version after a sample file test, never an edit of the old one.

### Advanced — adds

- Intraday `camt.052` and per-transaction `camt.054` feed early matching but never close a period; the end-of-day `camt.053` is the record.
- A fixture suite per bank and format from real, scrubbed statements; a new bank is onboarded only with three months of sample files passing.

## Edge cases

| Case | Expected behaviour |
|---|---|
| File for IBAN `EG…1234` uploaded to the account `EG…9876` (or another tenant's account) | `422 STATEMENT_ACCOUNT_MISMATCH`; nothing stored but the rejected-file record |
| MT940 `:61:251231` with entry date `0102` | Entry date is 2 January of the next year, not of 2025 |
| `:61:` with `RD` mark | Reversal of a debit: a positive line linked by reference to the original, never a deletion |
| CAMT.053 version `.08` with `<Sts><Cd>BOOK</Cd></Sts>` | Parsed by the namespace's mapping; a version we have no mapping for is `422 STATEMENT_LAYOUT_UNKNOWN` |
| One CAMT credit of 250,000.00 with 180 `TxDtls` | One statement line with 180 details; details must sum to 250,000.00 or the file is rejected |
| Bank export with `(1,250.00)` in the Credit column, dates `05/04/2026`, Windows-1256 Arabic descriptions | Decoded per the layout (`backend/files/csv-edge-cases.md`): −125000 piasters on 5 April, Arabic text readable |
| Excel date cell holding `46117` | Converted from the 1900 serial system to a date, never stored as a number |
| Opening + lines differs from closing by 0.01 | `422 STATEMENT_UNBALANCED` with the difference; finance asks the bank, nothing half-imported |
| Attacker uploads XML with an external entity pointing at `/etc/passwd`, or a 2 GB file | Entities disabled → parse error `422`; size cap → `413` before reading |
| Data at 100×: 300,000 entries in a month's CAMT.053 for a payment collection account | Streamed parse, lines inserted in batches of 5,000 with `COPY` or multi-row inserts, balance check over the running sum, never the whole DOM in memory |
| Twice / parallel: the same file uploaded twice, or by two people at once | Import key `(TenantId, BankAccountId, FileHash)`: one import; overlapping statements dedupe by bank reference or row hash |

## Example — Standard, TypeScript

```ts
const Line61 = /^(\d{6})(\d{4})?(R?[CD])([A-Z])?(\d{1,12},\d{0,3})([NFS][A-Z0-9]{3})([^\r\n]{1,16}?)(?:\/\/([^\r\n]{1,16}))?(?:\r?\n([^\r\n]{1,34}))?$/

export function ParseMt940Line(Body: string, Currency: string) {
  const M = Line61.exec(Body.trim())
  if (!M) throw new AppError("STATEMENT_LINE_INVALID", 422)
  const [, ValueDate, EntryDate, Mark, , Amount, TxType, OwnerRef, BankRef] = M
  const Value = ParseYyMmDd(ValueDate)
  const Booking = EntryDate ? EntryDateNear(Value, EntryDate) : Value
  const Minor = ToMinor(Amount.replace(/,$/, "").replace(",", "."), Currency)
  const Credit = Mark === "C" || Mark === "RD"
  return { ValueDate: Value, BookingDate: Booking, AmountMinor: Credit ? Minor : -Minor, IsReversal: Mark.startsWith("R"), TxType, OwnerRef: OwnerRef === "NONREF" ? null : OwnerRef, BankRef: BankRef ?? null }
}

export function CheckBalances(OpeningMinor: bigint, ClosingMinor: bigint, Lines: { AmountMinor: bigint }[]) {
  const Sum = Lines.reduce((S, L) => S + L.AmountMinor, 0n)
  if (OpeningMinor + Sum !== ClosingMinor) throw new AppError("STATEMENT_UNBALANCED", 422, { Difference: String(ClosingMinor - OpeningMinor - Sum) })
}
```

`ToMinor` is the function of `backend/data/money.md`, so `"1250,5"` becomes `125050`, `"1250,"` (comma with no decimals, valid in MT940) becomes `125000`, and more decimals than the currency allows is rejected. `ParseYyMmDd` reads `20YY`; `EntryDateNear` picks the year that puts the entry date within six months of the value date. The `:86:` narrative is joined from its continuation lines before parsing. CAMT parsing uses a streaming XML parser with entities off, mapping each namespace version through its own small table.

Other stacks: libraries exist (`mt940` parsers in Python and Java, ISO 20022 bindings); keep the account check, balance check and minor-unit conversion ours.

## Verify

- [ ] `[M]` A statement for a different account number is rejected whole.
- [ ] `[M]` A file whose lines do not sum from opening to closing is rejected with the difference.
- [ ] `[S]` A two-part MT940 (`:60M:`/`:62M:`) imports as one statement and balances.
- [ ] `[S]` A CAMT batch entry stores its details, and they sum to the entry.
- [ ] `[A]` Every onboarded bank's fixture suite passes in CI.

## Pitfalls

- **Sniffing the format from the file alone** → a changed export imported with shifted columns → configured layout plus fingerprint.
- **`parseFloat("1.250,50")`** → wrong amounts by a factor of 1,000 → per-layout decimal rule and `ToMinor`.
- **Importing `PDNG` entries** → lines that later vanish → booked only.
- **Skipping the balance check** → a missing page goes unnoticed for months → opening + lines = closing.

## Related

`domains/accounting/bank-reconciliation.md` · `backend/files/csv-edge-cases.md` · `backend/files/idempotent-imports.md` · `security/xml-xxe.md` · `integrations/sftp-file-drops.md` · `backend/data/money.md`
