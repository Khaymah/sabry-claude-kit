# Cash flow statement

- **Situation:** "قائمة التدفقات النقدية", cash flow from operating, investing and financing activities, "profit is high but there is no cash", indirect method from net profit, direct method of receipts and payments, cash flow for the auditor or the bank, the statement does not reconcile to the cash balance.
- **Skip when:** the owner wants a cash forecast of expected receipts and payments (that is a projection from open invoices and bills, not a financial statement), or statements come from the external accounting system.
- **Decision:** the cash flow statement is derived from posted ledger movements: every balance-sheet account carries a cash-flow classification, the indirect method starts from net profit for the range, adds back non-cash items and the changes in each classified account, and the statement proves itself (operating + investing + financing + FX effect = closing cash − opening cash) or is returned flagged, never balanced with a hidden plug. Line labels, the classification of interest and dividends, and whether overdrafts count as cash are the accountant's policy and win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Indirect method for a month or year, one currency, classification per account |
| Standard | Comparatives, exclusion of closing and opening entries, FX effect line, non-cash investing purchases |
| Advanced | Direct method from cash lines, per-company and consolidated statements |

## Rules

### Minimum — always, never cut

- `Accounts.CashFlowClass` in (`Cash`, `WorkingCapital`, `NonCash`, `Investing`, `Financing`) plus `CashFlowLine` (the label, e.g. "Change in trade receivables"); set on every Asset, Liability and Equity posting account.
- `Cash` = cash on hand, current accounts and deposits the accountant treats as cash equivalents (`IsCashEquivalent`); transfers between two `Cash` accounts never appear in the statement.
- Movement per account = posted debits − credits over `[From, To]` by `EntryDate` (tenant zone), read from `AccountPeriodBalances` for whole periods plus lines for partial ones (`domains/accounting/trial-balance-reports.md`).
- Net profit = Income − Expense over the range; each classified account contributes −movement (an asset increase uses cash, a liability increase brings cash).
- Proof: the four sections must equal the movement of `Cash` accounts; otherwise the response carries `Unbalanced: true`, the difference and the accounts with movement and no classification, and an alert fires.
- Tenant filter on every query; `From`/`To` validated as dates with `From <= To` and at most 366 days per column → else 400 `VALIDATION_FAILED`.

### Standard — adds

- Entries with `SourceType` `YearClose` and `Opening` are excluded from all movements, or a range that crosses year-end shows net profit twice (once in P&L, once in retained earnings) and opening balances as cash inflows.
- Unrealised FX on `Cash` accounts (`SourceType = 'FxRevaluation'`, `domains/accounting/fx-revaluation.md`) is removed from operating and shown as "Effect of exchange rate changes on cash".
- Non-cash investing: an asset bought on credit is posted against an `AssetPayables` account classified `Investing`, so the asset and the unpaid amount net out; the paid part shows as investing outflow when paid. A note lists the non-cash amount.
- Accumulated depreciation and amortisation accounts are `NonCash`, so the expense is added back. Every line of an `AssetDisposal` entry other than cash (cost, accumulated depreciation, gain or loss) is treated as `Investing`, so investing shows the proceeds and operating is untouched (`domains/accounting/fixed-assets.md`).
- Interest and dividends paid or received: classification is a tenant setting confirmed by the accountant (operating or financing / investing); default operating for interest, financing for dividends paid.
- Comparatives run the same function for the previous range; the response returns both ranges and each closed period's `CloseVersion`.

### Advanced — adds

- Direct method: each cash line is attributed to the classes of the other lines of its entry pro rata by functional amount, remainder on the largest line; a check proves direct and indirect totals equal per section.
- Consolidated cash flow eliminates intercompany cash transfers (`domains/accounting/consolidation.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Depreciation 10,000.00 in March, no cash moved | Accumulated depreciation is `NonCash`: added back in operating; cash movement unaffected |
| Asset of cost 100,000.00, accumulated depreciation 60,000.00, sold for 50,000.00 (gain 10,000.00) | Investing +50,000.00; operating unchanged by the disposal and the gain |
| Customer pays 50,000.00 of last month's invoices | Trade receivables fall by 50,000.00 → +50,000.00 in operating |
| Range 1 Dec–31 Jan crosses the year-end closing entry | `YearClose` lines excluded; net profit appears once |
| Car bought for 400,000.00, 100,000.00 paid, rest on credit | Investing outflow 100,000.00; the 300,000.00 shown as a non-cash note, not as an operating inflow |
| Transfer of 20,000.00 from bank to the cashier's safe | Both accounts are `Cash`; no line in the statement |
| USD bank revalued +35,000.00 at month end | Operating excludes it; "Effect of exchange rate changes" shows 35,000.00; proof holds |
| Account "Shareholder current account" created this year with no class | Statement returned with `Unbalanced: true` naming the account; alert; never plugged into operating |
| Old rows: opening balances imported as an `Opening` entry on go-live day | Excluded from movements; opening cash comes from balances before `From` |
| Data at 100×: yearly statement over 20M lines and 3,000 accounts | One grouped query on the period summary joined to `Accounts` by class; lines read only for partial edge periods and excluded source types via `(TenantId, SourceType, EntryDate)` |
| `TenantId` in the query, `From` after `To`, or a 10-year range | Tenant from the session only; 400 `VALIDATION_FAILED` for the dates |
| Twice / parallel: statement built while postings commit | One `REPEATABLE READ` read-only transaction; all sections come from one snapshot, so the proof holds |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CashFlow(TenantId: string, From: string, To: string) {
  return db.transaction(async (Tx) => {
    const Rows = await Tx.execute<{ Class: string | null; Line: string; MoveMinor: string }>(sql`
      SELECT CASE WHEN A."Type" IN ('Income', 'Expense') AND E."SourceType" <> 'AssetDisposal' THEN 'Profit'
                  WHEN E."SourceType" = 'AssetDisposal' AND A."CashFlowClass" IS DISTINCT FROM 'Cash' THEN 'Investing'
                  ELSE A."CashFlowClass" END AS "Class",
             COALESCE(A."CashFlowLine", A."Name") AS "Line", SUM(L."DebitMinor" - L."CreditMinor")::text AS "MoveMinor"
      FROM "JournalLines" L
      JOIN "JournalEntries" E ON E."TenantId" = L."TenantId" AND E."Id" = L."EntryId"
      JOIN "Accounts" A ON A."TenantId" = L."TenantId" AND A."Id" = L."AccountId"
      WHERE L."TenantId" = ${TenantId} AND E."Status" = 'Posted' AND E."EntryDate" BETWEEN ${From}::date AND ${To}::date
        AND E."SourceType" NOT IN ('YearClose', 'Opening')
      GROUP BY 1, 2`)
    const Sum = (Classes: (string | null)[], Sign: bigint) => Rows.filter((R) => Classes.includes(R.Class)).reduce((S, R) => S + Sign * BigInt(R.MoveMinor), 0n)
    const NetProfit = Sum(["Profit"], -1n)
    const Sections = { Operating: NetProfit + Sum(["WorkingCapital", "NonCash"], -1n), Investing: Sum(["Investing"], -1n), Financing: Sum(["Financing"], -1n) }
    const CashMove = Sum(["Cash"], 1n)
    const Difference = CashMove - Sections.Operating - Sections.Investing - Sections.Financing
    return { From, To, NetProfit, Sections, CashMove, Unbalanced: Difference !== 0n, Difference, Unclassified: Rows.filter((R) => R.Class === null) }
  }, { isolationLevel: "repeatable read", accessMode: "read only" })
}
```

The example reads lines directly for brevity; at volume the whole-period part comes from `AccountPeriodBalances` minus the excluded entries' lines. The FX-effect split and the line-level detail use the same rows grouped by `CashFlowLine`. Amounts leave the API in the project's money type.

## Verify

- [ ] `[M]` For a closed year, the proof difference is zero and closing cash equals the trial balance of `Cash` accounts.
- [ ] `[M]` A bank-to-cash transfer changes no line of the statement.
- [ ] `[S]` A range crossing year-end shows net profit once.
- [ ] `[S]` A new balance-sheet account with movement and no class makes the statement `Unbalanced` and alerts.
- [ ] `[A]` Direct and indirect methods give the same section totals for the same range.

## Pitfalls

- **Balancing the statement with a "difference" line inside operating** → a classification bug hides for years → flag and alert.
- **Including the year-end closing entry** → profit counted twice in a range over year-end → exclude `YearClose` and `Opening`.
- **Asset purchase on credit through ordinary payables** → fake operating inflow and investing outflow → `AssetPayables` classified investing.

## Related

`domains/accounting/trial-balance-reports.md` · `domains/accounting/chart-of-accounts.md` · `domains/accounting/fx-revaluation.md` · `domains/accounting/fixed-assets.md` · `domains/accounting/year-end-closing.md` · `backend/reporting/period-comparisons.md`
