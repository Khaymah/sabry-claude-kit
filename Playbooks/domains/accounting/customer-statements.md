# Customer statements

- **Situation:** "كشف حساب عميل", sending every customer their monthly statement by email or WhatsApp, opening balance and running balance, "the customer says our statement doesn't match theirs", statement in USD for a foreign customer, balance confirmation letters for the auditor ("مصادقة رصيد"), customer portal showing their own statement.
- **Skip when:** customers never carry a balance (cash sales only). Open items, allocation and aging rules are `domains/accounting/accounts-receivable.md`; this file is the statement document built on them.
- **Decision:** a statement is generated from the customer's posted ledger lines on receivable accounts (never from invoice tables), with an opening balance as of the day before the range, every posted document and reversal in `EntryDate` order with a running balance, and a closing balance that must equal open items minus unallocated credits; a sent statement is stored as an immutable snapshot, so a later change produces a new version instead of altering what the customer received. Layout, which sections appear (cheques in hand, aging) and delivery channels the owner chooses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | On-demand statement for one customer and a date range, PDF download |
| Standard | Monthly bulk statements, stored snapshots, aging section, cheques in hand, foreign-currency customers |
| Advanced | Customer portal, balance confirmations with replies, party summary table for very old customers |

## Rules

### Minimum — always, never cut

- Lines come from posted entries only, on accounts mapped as `Receivables`, filtered by `PartyType = 'Customer'` and `PartyId`. `ChequesReceivable` is the company's asset, not the customer's balance: under the `OnReceipt` cheque policy the receipt already credits Receivables (`domains/accounting/cheques-post-dated.md`).
- Opening balance = the party's posted lines before `From`; closing = opening + movements; both in the customer's currency of the statement.
- Rows ordered by `EntryDate`, then posting time, then id, with a running balance from a window function; an entry and its reversal both appear, each on its own date.
- Each row shows document type, number, date, due date (invoices), debit, credit and running balance; memo text never exposes internal notes.
- `From`/`To` validated as dates, `From <= To`, at most 366 days → else 400 `VALIDATION_FAILED`; amounts leave in the project's money type (`backend/data/money.md`).
- Tenant filter on every query; a customer id from another tenant → 404; a portal user gets only their own customer's statement, any other id → 404.

### Standard — adds

- Proof on every statement: closing balance = sum of open invoices (as of `To`) − unallocated payments and credits; a mismatch is shown to staff as a warning and alerts, and the statement is not sent automatically.
- Aging section as of `To` uses the receivables aging rules (`domains/accounting/accounts-receivable.md`); unallocated credit is its own column.
- Cheques not yet cleared are listed in a separate section: under `OnClearance` they have not reduced the balance yet, under `OnReceipt` they already have and a bounce will raise it again.
- Foreign-currency customers get one statement per currency from `TxnAmountMinor`; currencies are never added together.
- Monthly run: `StatementRuns (Id, TenantId, PeriodKey)` unique per tenant and month, `Statements (Id, TenantId, RunId, CustomerId, Version, From, To, OpeningMinor, ClosingMinor, Currency, FileId, ContentHash, SentAt)` unique `(TenantId, RunId, CustomerId, Currency, Version)`; customers with zero balance and no activity are skipped.
- The PDF (Arabic RTL, `backend/files/pdf-generation.md`) is generated once and stored; resending sends the stored file through a signed, expiring link (`backend/files/signed-urls-storage.md`).
- When a reopened period changes a sent statement's figures, the next view shows "superseded by version 2"; version 1 is kept.

### Advanced — adds

- `PartyPeriodBalances (TenantId, AccountId, PartyType, PartyId, PeriodId, DebitMinor, CreditMinor)` maintained in the posting transaction like `AccountPeriodBalances` (`domains/accounting/general-ledger.md`), so the opening balance of a 10-year-old customer costs one indexed sum.
- Balance confirmations: `BalanceConfirmations (Id, TenantId, CustomerId, AsOf, BalanceMinor, Currency, Token, Status, ReplyMinor, ReplyNote)`; the customer agrees or states their balance through a single-use link; disagreements create a reconciliation task.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice in March reversed in April; statement for March | March shows the invoice; April's statement shows the reversal; March's figures do not change |
| Statement for 1–31 March generated again in June | Same rows and balances (only `EntryDate <= 31 March` count), unless a period was reopened, then a new version |
| Customer pays 5,000.00 with no invoice named | Credit row on the payment date; unallocated credit column in aging; balance reduced |
| Customer with USD and EGP invoices | Two statements, one per currency |
| Cheque of 20,000.00 in hand under `OnClearance` | Listed under "cheques in hand", balance unchanged until it clears |
| Closing balance 120,000.00, open items minus credits 118,500.00 | Warning and alert; excluded from automatic sending until reconciled |
| Old rows: customers migrated with opening open items | Opening balance comes from the `Opening` entry's party lines (`domains/accounting/opening-balances-migration.md`) |
| Data at 100×: 25k customers in the monthly run | Job processes customers in batches of 500 with one grouped query for openings and one for movements per batch; PDFs rendered in a worker pool; index `(TenantId, PartyId, EntryDate)` on receivable lines |
| Portal user changes the customer id in the URL, or asks for a 3-year range | 404 `CUSTOMER_NOT_FOUND`; 400 `VALIDATION_FAILED` for the range |
| Twice / parallel: monthly run triggered twice | Unique `(TenantId, PeriodKey)` on runs and `(RunId, CustomerId, Currency, Version)` on statements: each customer gets one statement and one message |

## Example — Standard, Bun + Hono + Drizzle

```sql
WITH Party AS (
  SELECT L."DebitMinor", L."CreditMinor", E."EntryDate", E."PostedAt", L."Id", E."SourceType", E."SourceId", L."Memo"
  FROM "JournalLines" L
  JOIN "JournalEntries" E ON E."TenantId" = L."TenantId" AND E."Id" = L."EntryId" AND E."Status" = 'Posted'
  WHERE L."TenantId" = $1 AND L."PartyType" = 'Customer' AND L."PartyId" = $2 AND L."Currency" = $5
    AND L."AccountId" IN (SELECT "AccountId" FROM "AccountMappings" WHERE "TenantId" = $1 AND "Role" = 'Receivables')
    AND E."EntryDate" <= $4::date),
Opening AS (SELECT COALESCE(SUM("DebitMinor" - "CreditMinor"), 0) AS "OpeningMinor" FROM Party WHERE "EntryDate" < $3::date)
SELECT P."EntryDate", P."SourceType", P."SourceId", P."DebitMinor", P."CreditMinor",
       O."OpeningMinor" + SUM(P."DebitMinor" - P."CreditMinor") OVER (ORDER BY P."EntryDate", P."PostedAt", P."Id") AS "RunningMinor"
FROM Party P CROSS JOIN Opening O
WHERE P."EntryDate" >= $3::date
ORDER BY P."EntryDate", P."PostedAt", P."Id";
```

`$3`/`$4` are `From`/`To` as local dates, `$5` the statement currency; for a foreign-currency statement the amounts are each line's `TxnAmountMinor` on its side instead of the functional columns (`domains/accounting/multi-currency.md`). At the Advanced level the opening part reads `PartyPeriodBalances` for whole periods and only scans lines of the partial period; the same columns feed the PDF and the stored snapshot. Document numbers are joined from the source tables in one query per statement by `SourceType` and ids, never per row. Run on PostgreSQL 16: the window runs after the `From` filter, so the first row's running balance is opening + its own amount.

## Verify

- [ ] `[M]` Each statement's closing balance equals the customer's ledger balance at `To`.
- [ ] `[M]` A portal user cannot read another customer's statement by changing the id.
- [ ] `[S]` Re-running a sent month produces identical bytes unless a period was reopened.
- [ ] `[S]` Aging total at `To` equals the closing balance for every customer.
- [ ] `[A]` A balance confirmation link works once and records the reply.

## Pitfalls

- **Building statements from invoices and payments tables** → misses reversals, credit notes and opening balances; never matches the books → ledger party lines.
- **Hiding reversed pairs** → customer sees a different history than the auditor → show both.
- **Regenerating a sent statement in place** → the customer's copy no longer matches ours → stored, versioned snapshots.

## Related

`domains/accounting/accounts-receivable.md` · `domains/accounting/cheques-post-dated.md` · `domains/accounting/general-ledger.md` · `backend/files/pdf-generation.md` · `backend/files/signed-urls-storage.md` · `backend/reporting/report-snapshots.md`
