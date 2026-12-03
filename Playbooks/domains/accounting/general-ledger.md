# General ledger posting

- **Situation:** posting invoices, payments, bills, refunds, stock movements to the books automatically, "الاستاذ العام", account statement, balance per month, "القيد اتكرر", "الفاتورة متقيدتش".
- **Skip when:** the books live in an external accounting system; then export documents with their own ids and let it post.
- **Decision:** every business document posts through one posting service that turns it into one journal entry keyed by `(TenantId, SourceType, SourceId, Purpose)` with a unique constraint, in the same transaction as the document's state change (or via an outbox when that is impossible); balances are kept per account per period in a summary table updated in that transaction. Posting rules (which accounts, which purpose names) the owner or the project already defined win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few document types posting in the same transaction, balances summed from lines |
| Standard | Posting rules per document type, unique source key, period balances, account statements |
| Advanced | High volume, outbox posting, sub-ledgers (customers, suppliers, stock) reconciled to control accounts |

## Rules

### Minimum — always, never cut

- One function per document type builds the lines (`BuildInvoiceEntry`, `BuildPaymentEntry`); controllers never write journal lines.
- `UNIQUE ("TenantId", "SourceType", "SourceId", "Purpose")` on `JournalEntries`. Purpose separates several entries for one document (`Issue`, `Reverse`, `CostOfSales`). Posting the same document twice hits the constraint → treated as already posted, not an error to the user.
- The document change and its entry commit together. A document marked issued with no entry, or an entry with no document, must be impossible.
- Accounts come from `AccountMappings` by role (`domains/accounting/chart-of-accounts.md`), resolved inside the transaction.
- Entry date = the document's accounting date in the tenant's zone, not the posting time.
- Cancelling a posted document posts its reversal (`Purpose = 'Reverse'`, `domains/accounting/journal-entries.md`); the original entry is never deleted.

### Standard — adds

- `AccountPeriodBalances (TenantId, AccountId, PeriodId, DebitMinor, CreditMinor)` updated by relative increments (`SET "DebitMinor" = "DebitMinor" + $1`) in the posting transaction, upserted with `ON CONFLICT`. Lines locked in `(AccountId)` order to avoid deadlocks (`backend/data/concurrency.md`).
- Balance at a date = sum of closed periods' summary rows + lines of the current period up to that date. Opening balance of an account statement = the same up to the day before.
- Party sub-ledger: receivable and payable lines carry `PartyType` + `PartyId`, so customer and supplier balances come from the ledger, not from a separate mutable column.
- `AccountPeriodBalances` includes the `YearClose` entry's lines (and their reversal) in the last period; P&L and movement figures read from it subtract those lines (`domains/accounting/trial-balance-reports.md`, `domains/accounting/year-end-closing.md`).
- A nightly check compares `AccountPeriodBalances` with `SUM` of lines per account and period and alerts on any difference; it never auto-fixes.
- Posting rule changes apply to documents posted after the change; past entries are not regenerated.

### Advanced — adds

- When the document lives in another service, an `Outbox` row in the document transaction feeds a posting job (`backend/reliability/background-jobs.md`); the unique source key makes retries harmless; failures are visible as "documents not posted" on an admin page.
- Control accounts (Receivables, Payables, Inventory) are reconciled daily to their sub-ledgers; a difference is an alert.
- Several legal companies in one tenant: `CompanyId` on `Accounts`, `FiscalPeriods`, `JournalEntries`, `AccountMappings` and the counter kind; every entry balances within its company (`domains/accounting/intercompany.md`, `domains/accounting/consolidation.md`). `PostCompanyDocument` and `LockOpenCompanyPeriod` below are the company-scoped forms; single-company tenants keep `PostDocument`.
- Balance queries for dashboards read the summary table only; drill-down reads lines with keyset pagination (`backend/api/pagination.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice issued, then the posting job retried after a timeout | Unique source key: the second insert conflicts, the job finishes as success; one entry |
| Invoice cancelled after posting | A reversing entry with `Purpose = 'Reverse'`; the period summary moves by the reversal in the reversal's period |
| Document dated in a closed period | Behaviour from `domains/accounting/period-close.md`: 422 unless the period is reopened, or posted to the first open period if the owner chose that rule |
| Mapping for `VatOutput` missing for a tenant | 422 `ACCOUNT_MAPPING_MISSING`; the document is not issued (same transaction) |
| Document with zero total (100% discount) | No entry, or an entry the owner wants for statistics; never an entry with zero lines |
| Account statement requested from 1 March for a 3-year-old account | Opening balance from summary rows + lines, no full scan |
| Old rows: documents issued before the ledger existed | One opening-balance entry per account dated at go-live; old documents are marked `PostedBeforeLedger`, never re-posted |
| Tenant A's posting reads tenant B's mapping | Impossible: mappings read with the tenant filter; tests cover it |
| Data at 100×: 50k invoices issued in a month-end run | Posted in batches of 1,000 per transaction; summary rows updated once per account per batch with summed amounts |
| Twice / parallel: payment webhook and admin "mark paid" for the same payment | Unique `(SourceType = 'Payment', SourceId, 'Receive')`; the second gets the existing entry back |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostDocument(Tx: TTx, TenantId: string, Source: { Type: string; Id: string; Purpose: string; Date: string; CompanyId?: string }, Lines: TLine[]) {
  const PeriodId = Source.CompanyId ? await LockOpenCompanyPeriod(Tx, TenantId, Source.CompanyId, Source.Date) : await LockOpenPeriod(Tx, TenantId, Source.Date)
  const Inserted = await Tx.insert(JournalEntries).values({
    TenantId, CompanyId: Source.CompanyId, SourceType: Source.Type, SourceId: Source.Id, Purpose: Source.Purpose,
    EntryDate: Source.Date, Status: "Draft",
  }).onConflictDoNothing({ target: [JournalEntries.TenantId, JournalEntries.SourceType, JournalEntries.SourceId, JournalEntries.Purpose] })
    .returning({ Id: JournalEntries.Id })
  if (Inserted.length === 0) return { AlreadyPosted: true, EntryId: await ExistingEntryId(Tx, TenantId, Source) }
  const EntryId = Inserted[0].Id
  await Tx.insert(JournalLines).values(Lines.map((L) => ({ ...L, TenantId, EntryId })))
  await PostEntry(Tx, TenantId, EntryId, SYSTEM_USER_ID, FiscalYearOf(Source.Date))
  const PerAccount = new Map<string, { DebitMinor: bigint; CreditMinor: bigint }>()
  for (const L of Lines) {
    const T = PerAccount.get(L.AccountId) ?? { DebitMinor: 0n, CreditMinor: 0n }
    PerAccount.set(L.AccountId, { DebitMinor: T.DebitMinor + L.DebitMinor, CreditMinor: T.CreditMinor + L.CreditMinor })
  }
  const Rows = [...PerAccount].sort(([A], [B]) => A.localeCompare(B)).map(([AccountId, T]) => ({ TenantId, AccountId, PeriodId, ...T }))
  await Tx.insert(AccountPeriodBalances).values(Rows).onConflictDoUpdate({
    target: [AccountPeriodBalances.TenantId, AccountPeriodBalances.AccountId, AccountPeriodBalances.PeriodId],
    set: { DebitMinor: sql`${AccountPeriodBalances.DebitMinor} + excluded."DebitMinor"`, CreditMinor: sql`${AccountPeriodBalances.CreditMinor} + excluded."CreditMinor"` },
  })
  return { AlreadyPosted: false, EntryId }
}

export const PostCompanyDocument = (Tx: TTx, TenantId: string, CompanyId: string, Source: { Type: string; Id: string; Purpose: string; Date: string }, Lines: TLine[]) =>
  PostDocument(Tx, TenantId, { ...Source, CompanyId }, Lines)

export async function LockOpenCompanyPeriod(Tx: TTx, TenantId: string, CompanyId: string, EntryDate: string) {
  const [Period] = await Tx.execute<{ Id: string; Status: string }>(sql`
    SELECT "Id", "Status" FROM "FiscalPeriods"
    WHERE "TenantId" = ${TenantId} AND "CompanyId" = ${CompanyId} AND ${EntryDate}::date BETWEEN "StartDate" AND "EndDate"
    FOR SHARE`)
  if (!Period) throw new AppError("PERIOD_MISSING", 422, { CompanyId })
  if (Period.Status !== "Open") throw new AppError("PERIOD_CLOSED", 422, { CompanyId, PeriodId: Period.Id })
  return Period.Id
}
```

`LockOpenPeriod` (`domains/accounting/period-close.md`) takes the period's share lock first and throws 422 `PERIOD_CLOSED` or `PERIOD_MISSING`. Lines are merged per account and written as one multi-row upsert in account order, so an entry of any size costs one statement and concurrent postings lock summary rows in the same order.

## Verify

- [ ] `[M]` Issuing the same invoice twice (or retrying the job) leaves one entry.
- [ ] `[M]` A failure after the document update rolls back both the document and the entry.
- [ ] `[S]` Nightly check: summary rows equal `SUM` of lines for every account and period.
- [ ] `[S]` A customer's balance from the ledger equals the sum of their open invoices minus unallocated payments.
- [ ] `[A]` Killing the posting worker mid-batch and restarting yields no duplicates and no missing entries.

## Pitfalls

- **Posting in an `afterCommit` hook or fire-and-forget promise** → documents without entries after a crash → same transaction or outbox.
- **Customer balance as a mutable column on `Customers`** → drifts from the books → derive from party-tagged lines.
- **Regenerating old entries after a mapping change** → filed reports change → rules apply forward only.

## Related

`domains/accounting/journal-entries.md` · `domains/accounting/period-close.md` · `domains/accounting/trial-balance-reports.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md` · `backend/data/concurrency.md`
