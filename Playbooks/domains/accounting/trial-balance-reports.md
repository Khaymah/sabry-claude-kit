# Trial balance and financial reports

- **Situation:** "ميزان المراجعة", income statement / P&L ("قائمة الدخل", "الارباح والخسائر"), balance sheet ("الميزانية"), comparative months, "الميزانية مش متزنة", reports changed after a reversal or a reopened month.
- **Skip when:** reports come from the external accounting system the app exports to.
- **Decision:** every financial report is derived from posted journal lines (through the per-period summary) by account `Type` and date range, never from documents or cached totals on documents; a report must prove itself (trial balance debits = credits, assets = liabilities + equity including current-year profit) and returns the period's `CloseVersion` so a figure from before a reopen is identifiable. Layout, grouping and sign display the owner or the accountant specified win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Trial balance and P&L for a date range from posted lines |
| Standard | Balance sheet, comparatives, drill-down, CloseVersion stamp, export |
| Advanced | Consolidation, cost-centre and branch reports, saved report snapshots for filings |

## Rules

### Minimum — always, never cut

- Only `Status = 'Posted'` entries count; drafts never appear in any financial report.
- Filter by `EntryDate` (a `date` in the tenant's zone), inclusive on both ends; never by `CreatedAt` or `PostedAt`.
- Reversals are ordinary posted entries: an entry and its reversal both appear, in their own dates; never hide reversed pairs by filtering on a flag, or a reversal dated in a later period moves figures between periods.
- Trial balance per account: opening (before `From`), period debits, period credits, closing. Totals of debits and credits must be equal; if not, the report returns it with an `Unbalanced` flag and an alert fires (it means a data bug).
- Every query filters by `TenantId`; amounts leave the API in the project's money type (`backend/data/money.md`).

### Standard — adds

- P&L = Income and Expense accounts over the range; balance sheet = Asset, Liability, Equity balances at the end date plus a computed "current year profit" line (Income − Expense from fiscal-year start to the end date) until the year-end closing entry exists, then that line is zero.
- Movement and P&L figures exclude `SourceType = 'YearClose'` entries (and their reversals) and treat `SourceType = 'Opening'` entries as opening, not movement (`domains/accounting/year-end-closing.md`, `domains/accounting/opening-balances-migration.md`). A range that contains the year end therefore shows pre-closing balances; the closing entry appears in the next year's opening. Figures read from `AccountPeriodBalances` subtract the `YearClose` lines the same way.
- Display signs from `Type`: credit-normal accounts shown positive when in credit. The stored data never changes sign for display.
- Header accounts show the sum of their descendants; inactive accounts with a balance or movement still appear.
- Each report response includes `AsOf`, `GeneratedAt` and, for each closed period it covers, its `CloseVersion`. A report saved or exported before a reopen shows as superseded when its versions no longer match.
- Comparatives (this month vs same month last year) run the same query twice with different ranges; no separate code path.
- Drill-down from a figure lists the lines behind it, keyset paginated, and their total equals the figure.
- Heavy reports (full year, all accounts, export) run as jobs when they exceed a few seconds (`backend/reliability/background-jobs.md`); exports protect cells against formula injection (`backend/files/import-export.md`).

### Advanced — adds

- Filing snapshots: a report used for a tax return is stored as a frozen JSON with its `CloseVersion`s; later corrections appear as differences against the snapshot, never by overwriting it.
- Consolidation eliminates intercompany accounts by mapping, per currency translated at stated rates (`domains/accounting/multi-currency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Entry in March reversed in April | March P&L includes the entry, April includes the reversal; March figures do not change after April's reversal |
| Entry and its reversal in the same month | Both lines appear in the trial balance movement; net effect zero on closing balance |
| March reopened, an adjustment posted, March closed again | March figures change; `CloseVersion` goes from 1 to 2; the earlier export shows "superseded" |
| Range 1–31 March, entry dated 31 March at 23:45 Cairo | Included (dates, not UTC timestamps) |
| Balance sheet mid-year before the year-end closing entry | Current-year profit line makes assets = liabilities + equity |
| Balance sheet after the closing entry for last year | Last year's profit sits in retained earnings; no double count with the current-year line |
| Account deactivated in June with movement in May | Appears in May's reports |
| Old rows: documents with totals that differ from their posted entries | Reports follow the ledger; a separate reconciliation lists the documents that disagree |
| Data at 100×: trial balance over 3 years, 20M lines | Built from `AccountPeriodBalances` for whole periods plus lines only for partial periods at the edges; one grouped query, no per-account loop |
| `From` after `To`, a malformed date, a 30-year range, or a `TenantId` in the query string | `400` at the edge (valid dates, `From <= To`, range within the configured maximum, default 5 years); the tenant comes from the session only |
| Twice / parallel: report generated while postings commit | Runs in one `REPEATABLE READ` read-only transaction, so totals come from one snapshot and still balance |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function TrialBalance(TenantId: string, From: string, To: string) {
  return db.transaction(async (Tx) => {
    const Rows = await Tx.execute<{ AccountId: string; OpeningMinor: string; DebitMinor: string; CreditMinor: string }>(sql`
      SELECT L."AccountId",
        COALESCE(SUM(L."DebitMinor" - L."CreditMinor") FILTER (WHERE E."EntryDate" < ${From}::date OR E."SourceType" = 'Opening'), 0) AS "OpeningMinor",
        COALESCE(SUM(L."DebitMinor") FILTER (WHERE E."EntryDate" >= ${From}::date AND E."SourceType" <> 'Opening'), 0) AS "DebitMinor",
        COALESCE(SUM(L."CreditMinor") FILTER (WHERE E."EntryDate" >= ${From}::date AND E."SourceType" <> 'Opening'), 0) AS "CreditMinor"
      FROM "JournalLines" L JOIN "JournalEntries" E ON E."Id" = L."EntryId" AND E."TenantId" = L."TenantId"
      WHERE L."TenantId" = ${TenantId} AND E."Status" = 'Posted' AND E."EntryDate" <= ${To}::date
        AND NOT (E."SourceType" = 'YearClose' AND E."EntryDate" >= ${From}::date)
      GROUP BY L."AccountId"`)
    const Debit = Rows.reduce((S, R) => S + BigInt(R.DebitMinor), 0n)
    const Credit = Rows.reduce((S, R) => S + BigInt(R.CreditMinor), 0n)
    return { Rows, Debit: String(Debit), Credit: String(Credit), Unbalanced: Debit !== Credit }
  }, { isolationLevel: "repeatable read", accessMode: "read only" })
}
```

The sample reads lines directly for clarity; at volume the opening part comes from `AccountPeriodBalances` (`domains/accounting/general-ledger.md`).

## Verify

- [ ] `[M]` Trial balance debits equal credits for any range on seeded data with reversals.
- [ ] `[M]` A draft entry changes no report.
- [ ] `[S]` Balance sheet balances on a mid-year date and on the day after the year-end close.
- [ ] `[S]` Reversing a March entry in April leaves March's P&L unchanged.
- [ ] `[S]` Reopen-and-adjust changes `CloseVersion`, and an earlier export is flagged superseded.
- [ ] `[A]` A filed snapshot never changes after a later adjustment.

## Pitfalls

- **P&L from invoices instead of the ledger** → misses credit notes, adjustments and reversals → ledger only.
- **Excluding "reversed" entries** → the reversal in a later month moves figures out of a closed month → show both.
- **Grouping by `CreatedAt::date` in UTC** → late-evening Cairo entries land in the next day or month → `EntryDate`.

## Related

`domains/accounting/general-ledger.md` · `domains/accounting/period-close.md` · `domains/accounting/journal-entries.md` · `backend/data/time-zones.md` · `backend/files/import-export.md`
