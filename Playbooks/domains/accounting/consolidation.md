# Consolidation

- **Situation:** "القوائم المالية المجمعة", group trial balance and statements for a holding company and its subsidiaries, mapping each company's chart to a group chart, eliminating intercompany balances and sales, translating a USD subsidiary into EGP, minority (non-controlling) interest, a subsidiary bought mid-year.
- **Skip when:** one legal company, or the group's auditors consolidate in a spreadsheet from each company's trial balance and only need exports (`domains/accounting/trial-balance-reports.md`).
- **Decision:** consolidation is a read-only run over the companies' posted books for one period end: each company's balances are mapped to a group chart, translated with stored rates, and combined with elimination and adjustment entries that live in a separate consolidation ledger, never in any company's books; the run's output is an immutable snapshot that records the inputs it used (each company's `CloseVersion`, rates, ownership), so a later reopen produces a new revision, never a silently different figure. Ownership, translation policy and elimination rules the group's accountant confirms win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Wholly owned companies in one currency, group chart mapping, intercompany balance elimination |
| Standard | Intercompany revenue and cost elimination, foreign subsidiaries translated, investment vs equity elimination, snapshots |
| Advanced | Non-controlling interest, acquisitions and disposals mid-year, unrealised profit in stock, several group levels |

## Rules

### Minimum — always, never cut

- Every posting account of every company maps to one `GroupAccounts` row (`Accounts.GroupAccountId`, `domains/accounting/chart-of-accounts.md`); any company account with a balance and no mapping blocks the run with 422 `GROUP_MAPPING_MISSING` and the list.
- The run reads only posted balances through each company's period summaries; nothing is written to company ledgers.
- Lines of the reported year's `YearClose` entry (and its reversal, if any) are taken out of the balances read, or a year-end run shows zero profit and the whole year inside retained earnings (`domains/accounting/year-end-closing.md`); earlier years' closing entries stay, since they are what put prior profit in retained earnings.
- `ConsolidationRuns (Id, TenantId, GroupId, PeriodEnd, Revision, Status, Inputs jsonb, SupersedesId)` with unique `(TenantId, GroupId, PeriodEnd) WHERE "Status" = 'Final'`; `Inputs` holds each company's `CloseVersion`, the rates and the ownership rows used.
- Eliminations are entries in `ConsolidationEntries` / `ConsolidationLines` (same shape and balance rule as journal entries, `domains/accounting/journal-entries.md`) tied to the run; they never touch a company's books.
- Intercompany due-from / due-to pairs (`domains/accounting/intercompany.md`) are eliminated against each other; an unmatched difference goes to a named `IcDifference` group account and is listed, never spread into other lines.
- The consolidated trial balance must balance; otherwise the run fails with the difference (a data or mapping bug).
- Every query is tenant-scoped; viewing a run requires rights over every company in the group (`backend/reporting/report-permissions.md`).

### Standard — adds

- Runs normally require each company's period to be closed; a run over open periods is marked `Draft` and cannot become `Final`.
- Translation of a subsidiary in another currency: assets and liabilities at the closing rate, income and expense at the period's average rate (or transaction rates), equity at historical rates; the difference goes to a translation reserve in equity (`domains/accounting/multi-currency.md`). Rates are stored in the run's inputs.
- Intercompany sales and purchases (and management fees) eliminated against each other by the intercompany link, so group revenue excludes them.
- Investment in subsidiary vs the subsidiary's equity at acquisition is eliminated once per run from stored acquisition data; any excess is goodwill, as confirmed by the accountant.
- Output: a snapshot of group trial balance, P&L and balance sheet (`backend/reporting/report-snapshots.md`); a rerun after a company reopens creates `Revision + 1` pointing to the one it supersedes.
- The applicable accounting standard (Egyptian Accounting Standards for consolidated statements) and any exemptions are the accountant's call; record the policy version in the run's inputs.

### Advanced — adds

- `GroupOwnership (ParentCompanyId, SubsidiaryCompanyId, OwnershipBps, ValidFrom, ValidTo)` dated rows (`backend/data/effective-dating.md`); non-controlling interest gets its share of the subsidiary's profit and net assets.
- A subsidiary acquired or sold mid-year contributes income and expense only for the days it was controlled.
- Unrealised profit on intercompany stock still on hand at period end is eliminated from inventory and from profit.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Company B added an account "Misc income 2" with a balance and no group mapping | 422 `GROUP_MAPPING_MISSING` naming B and the account; no run created |
| A shows due-from(B) 500,000.00, B shows due-to(A) 498,000.00 | Eliminated 498,000.00; 2,000.00 on `IcDifference`, listed with the unmatched transactions |
| A sold B goods for 1,000,000.00 | Group revenue and cost of sales both reduced by 1,000,000.00; group gross profit unchanged |
| USD subsidiary: closing rate 49.50, average 48.90 | Balance sheet at 49.50, P&L at 48.90, the difference to the translation reserve; both rates in `Inputs` |
| Company C reopens March after the March run was `Final` | The `Final` run is untouched; a new run is revision 2 and shows C's new `CloseVersion`; reports from revision 1 show as superseded |
| Run requested while company D's March is still open | Run created as `Draft`; making it `Final` → 409 `PERIODS_NOT_CLOSED` listing D |
| Old rows: group consolidated in spreadsheets for past years | Prior-year figures imported as a `Final` snapshot for comparatives; no elimination entries are recreated |
| Data at 100×: 30 companies, 4,000 accounts each, 12 periods | One grouped query per company over `AccountPeriodBalances` joined to `GroupAccountId`, results inserted with `INSERT … SELECT`; no per-account loop |
| Group id of another tenant, or a user with rights in only some companies | 404 `GROUP_NOT_FOUND`; 403 `REPORT_SCOPE_DENIED` for the partial rights |
| Twice / parallel: two accountants finalise runs for the same period end | Partial unique index: one becomes `Final`, the other gets 409 `CONSOLIDATION_ALREADY_FINAL` |

## Example — Standard, Bun + Hono + Drizzle

```sql
INSERT INTO "ConsolidationBalances" ("TenantId", "RunId", "CompanyId", "GroupAccountId", "LocalMinor", "GroupMinor")
SELECT B."TenantId", $2, A."CompanyId", A."GroupAccountId", SUM(B."DebitMinor" - B."CreditMinor"),
       ROUND(SUM(B."DebitMinor" - B."CreditMinor") * R."RateScaled" / 10000000000)::bigint
FROM "AccountPeriodBalances" B
JOIN "Accounts" A ON A."TenantId" = B."TenantId" AND A."Id" = B."AccountId"
JOIN "FiscalPeriods" P ON P."TenantId" = B."TenantId" AND P."Id" = B."PeriodId" AND P."CompanyId" = A."CompanyId"
JOIN "RunRates" R ON R."RunId" = $2 AND R."CompanyId" = A."CompanyId"
  AND R."RateClass" = CASE WHEN A."Type" IN ('Income', 'Expense') THEN 'Average' WHEN A."Type" = 'Equity' THEN 'Historical' ELSE 'Closing' END
WHERE B."TenantId" = $1 AND A."CompanyId" IN (SELECT "CompanyId" FROM "RunCompanies" WHERE "RunId" = $2)
  AND P."EndDate" <= $3 AND (A."Type" NOT IN ('Income', 'Expense') OR P."StartDate" >= $4)
GROUP BY B."TenantId", A."CompanyId", A."GroupAccountId", R."RateScaled";
```

`$3` is the period end and `$4` the fiscal-year start; balance-sheet accounts take all periods up to the end, P&L accounts only the current year. A company in the group currency has rate rows of exactly `10000000000` (1.0). The conversion rounds half away from zero once per company and group account (both currencies with exponent 2; otherwise scale as `ToFunctional` in `domains/accounting/multi-currency.md`); the translation reserve line takes `SUM` of balance-sheet and P&L differences so the translated trial balance balances exactly. For a period end that is a year end, a second statement over that year's `YearClose` lines adds them back with the opposite sign before translation. The statement was run on PostgreSQL 16 with driver-style untyped parameters (`$2` takes its type from `RunRates.RunId`, `$3`/`$4` from the date columns). Elimination entries are then built from `ConsolidationBalances` and the intercompany links, and the snapshot is written in the same `REPEATABLE READ` transaction.

## Verify

- [ ] `[M]` After a run, no row was inserted or changed in any company's `JournalEntries`.
- [ ] `[M]` The consolidated trial balance balances; intercompany accounts net to zero except `IcDifference`.
- [ ] `[S]` Reopening a company period never changes a `Final` run; the next run is a new revision.
- [ ] `[S]` Group revenue for a month with only intercompany sales is zero.
- [ ] `[A]` Non-controlling interest equals ownership share × subsidiary profit for the controlled days.

## Pitfalls

- **Posting eliminations into the parent company's books** → the parent's statutory statements are wrong → separate consolidation ledger.
- **Translating everything at the closing rate** → P&L moves with each devaluation and equity drifts → rate class per account type, reserve for the difference.
- **Plugging intercompany mismatches into another account** → errors hidden in the group figures → `IcDifference` with a list.

## Related

`domains/accounting/intercompany.md` · `domains/accounting/chart-of-accounts.md` · `domains/accounting/trial-balance-reports.md` · `domains/accounting/multi-currency.md` · `backend/reporting/report-snapshots.md` · `backend/data/effective-dating.md`
