# Opening balances migration

- **Situation:** moving the books from another system or Excel, "الارصدة الافتتاحية", "ميزان المراجعة الافتتاحي", importing open customer invoices and supplier bills, opening stock and fixed assets, going live in the middle of the fiscal year, "the opening balance doesn't match the old system".
- **Skip when:** a brand-new company with no history (start at zero), or the generic cutover plan (freeze, rehearsals, go/no-go) is what is needed: `devops/go-live-cutover.md` owns it; this file is the accounting content of that cutover.
- **Decision:** opening balances arrive as one balanced, posted `Opening` entry dated the cutover day (a mid-year go-live adds one P&L-only history entry per earlier month, both sides balanced through a clearing account that must net to zero), and every control account (receivables, payables, inventory, fixed assets, cheques, bank) is backed by imported open items whose sum must equal it before the import is accepted; any difference is parked on a named opening suspense account that must be zero at sign-off, and nothing pre-cutover is ever re-posted as history. The cutover date, suspense account and which monthly history to import are the accountant's decision and win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Go-live at the start of a fiscal year, trial balance plus open invoices and bills |
| Standard | Mid-year go-live, stock, fixed assets, bank outstanding items, cheques in hand, sign-off reconciliation |
| Advanced | Several companies or branches migrated in phases, foreign-currency balances, very large sub-ledgers |

## Rules

### Minimum — always, never cut

- One import row per run keyed `(TenantId, Type, FileHash)` (`backend/files/idempotent-imports.md`); every imported row stores `LegacyId` unique per tenant and type, so a rerun adds nothing.
- The opening entry: `SourceType = 'Opening'`, `SourceId` = the import id, dated the cutover day, posted through `PostDocument` (`domains/accounting/general-ledger.md`); debits must equal credits → else 422 `ENTRY_UNBALANCED` with both totals.
- Lines on receivable and payable control accounts are split per party (one line per customer or supplier with its net balance), so party balances come from the ledger from day one.
- Open items (invoices, bills, credit notes, unallocated payments) are imported as documents flagged `PostedBeforeLedger` with their original number, date, due date and open amount; they post nothing (the opening entry already carries their value) and never generate VAT, revenue or an e-invoice.
- Per control account and party: sum of open items = the opening line; any mismatch → 409 `OPENING_SUBLEDGER_MISMATCH` with the differences, and nothing is applied.
- A customer with a credit balance is imported as an unallocated opening payment, never as a negative invoice.
- Periods before the cutover are created and closed after the import, so nothing else can post into them (`domains/accounting/period-close.md`).
- Account and party codes are resolved inside the tenant only; an unknown code is a row error, never auto-created silently.

### Standard — adds

- Mid-year go-live: one `OpeningHistory` entry per past month of the fiscal year, dated its last day, with that month's Income and Expense movements balanced to a `HistoricalClearing` account; the cutover `Opening` entry carries the balance sheet at the day before cutover and its own balancing line to `HistoricalClearing` (a credit equal to year-to-date profit). `HistoricalClearing` must net to zero: a non-zero balance proves the monthly P&L and the balance sheet disagree. Monthly P&L and comparatives work; balance sheets before the cutover are unavailable.
- Stock: quantity and cost per item and warehouse; quantity × cost summed equals the inventory account (`domains/inventory/inventory-valuation.md`); negative or zero-cost items are listed and fixed before import.
- Fixed assets: cost, accumulated depreciation, in-service date and remaining life; the schedule continues from the cutover month (`domains/accounting/fixed-assets.md`); cost and accumulated totals equal their accounts.
- Bank: the opening balance equals the book balance; uncleared cheques and deposits in transit are imported as open ledger items, so the first bank reconciliation matches the first statement (`domains/accounting/bank-reconciliation.md`).
- Cheques in hand and under collection go into the cheque register (`domains/accounting/cheques-post-dated.md`) and must equal their accounts.
- The opening suspense account must be zero before sign-off; the sign-off sheet (trial balance, aging per party, stock value, asset register, bank) is approved by the accountant and audited (`backend/data/audit-log.md`).
- A wrong import after posting is reversed and re-imported, never deleted.

### Advanced — adds

- Foreign-currency balances carry `Currency`, `TxnAmountMinor` and the old system's book functional amount (not today's rate); the first revaluation compares against that (`domains/accounting/fx-revaluation.md`).
- Phased migration per company or branch, each with its own cutover day and sign-off.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Old trial balance debits exceed credits by 0.50 | 422 `ENTRY_UNBALANCED`; fixed in the source, or the accountant approves a 0.50 line to the opening suspense |
| Receivables control 1,250,000.00, open invoices sum to 1,247,300.00 | 409 `OPENING_SUBLEDGER_MISMATCH` with 2,700.00 and the customers whose totals differ |
| Invoice of 10,000.00 with 4,000.00 already paid | Imported with gross 10,000.00 and open 6,000.00; no VAT, revenue or e-invoice created |
| Customer overpaid by 1,500.00 | Imported as an unallocated opening payment of 1,500.00; allocation works normally after go-live |
| Go-live 1 July, fiscal year from January, year-to-date profit 900,000.00 | Six P&L-only `OpeningHistory` entries debiting `HistoricalClearing` 900,000.00 in total, the 1 July `Opening` balance sheet crediting it 900,000.00; clearing nets to zero; January–June closed after import |
| The same file uploaded twice | Same `FileHash`: the existing import is returned; no second entry |
| Old rows: legacy invoice numbers collide with the new numbering | Imported numbers kept as-is with a legacy series prefix; the counter continues from the configured start (`backend/data/ids-and-numbers.md`) |
| Data at 100×: 300k open invoices and 50k items | Loaded with `COPY` into a staging table, validated set-based, applied with `INSERT … SELECT` in chunks with a checkpoint (`backend/data/bulk-upsert-copy.md`) |
| Import file naming a customer code that exists only in another tenant | Row error "unknown customer"; no lookup outside the tenant |
| Twice / parallel: two admins start the opening import together | Advisory lock per tenant on the opening import plus the unique import key; the second gets 409 `IMPORT_IN_PROGRESS` |

## Example — Standard, Bun + Hono + Drizzle

```sql
WITH Opening AS (
  SELECT L."AccountId", L."PartyId", SUM(L."DebitMinor" - L."CreditMinor") AS "LedgerMinor"
  FROM "JournalLines" L JOIN "JournalEntries" E ON E."TenantId" = L."TenantId" AND E."Id" = L."EntryId"
  WHERE L."TenantId" = $1 AND E."SourceType" = 'Opening' AND E."SourceId" = $2 AND L."PartyId" IS NOT NULL
  GROUP BY 1, 2),
Items AS (
  SELECT "ControlAccountId" AS "AccountId", "PartyId", SUM("SignedOpenMinor") AS "ItemsMinor"
  FROM "OpeningOpenItems" WHERE "TenantId" = $1 AND "ImportId" = $2
  GROUP BY 1, 2)
SELECT COALESCE(O."AccountId", I."AccountId") AS "AccountId", COALESCE(O."PartyId", I."PartyId") AS "PartyId",
       COALESCE(O."LedgerMinor", 0) AS "LedgerMinor", COALESCE(I."ItemsMinor", 0) AS "ItemsMinor"
FROM Opening O FULL JOIN Items I ON I."AccountId" = O."AccountId" AND I."PartyId" = O."PartyId"
WHERE COALESCE(O."LedgerMinor", 0) <> COALESCE(I."ItemsMinor", 0);
```

`OpeningOpenItems` is the staging view of imported invoices, bills, credit notes and unallocated payments with `SignedOpenMinor` in the ledger's debit-positive convention (invoice +, customer credit −; bill −, supplier debit +). The import runs this check in the same transaction that posts the opening entry and applies the open items; any row back → 409 `OPENING_SUBLEDGER_MISMATCH` with the rows and a rollback. Run on PostgreSQL 16: a party whose items differ and a party with items but no opening line both come back; matching parties do not.

## Verify

- [ ] `[M]` The new trial balance at the cutover day equals the old system's closing trial balance line by line.
- [ ] `[M]` Rerunning the same import changes nothing.
- [ ] `[S]` Aging per customer and supplier at the cutover day equals the old system's aging.
- [ ] `[S]` The opening suspense account is zero at sign-off; stock value and asset register equal their accounts.
- [ ] `[A]` Foreign customer balances equal the old system in both currencies.

## Pitfalls

- **Re-posting historic invoices to build balances** → VAT, revenue and e-invoices duplicated → one opening entry plus `PostedBeforeLedger` items.
- **Lump-sum receivables with no customer detail** → no statements, no aging → per-party lines and open items.
- **Leaving the suspense account "to fix later"** → never fixed, audit qualification → zero before sign-off.

## Related

`devops/go-live-cutover.md` · `domains/accounting/general-ledger.md` · `domains/accounting/accounts-receivable.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/bank-reconciliation.md` · `backend/files/idempotent-imports.md`
