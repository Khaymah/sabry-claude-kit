# FX revaluation at period end

- **Situation:** month-end revaluation of foreign-currency balances, unrealised exchange gains and losses ("فروق عملة غير محققة"), USD bank account or customer balances after the pound moves, reversal on the first day of next month.
- **Skip when:** the tenant holds no foreign-currency monetary balances, or the accountant revalues manually in the external books.
- **Decision:** at each period end a job revalues open foreign-currency monetary balances (bank, cash, receivables, payables) at the closing rate, posts one unrealised gain/loss entry per period dated on its last day, and an auto-reversing entry dated the first day of the next period, both sourced from a `RevaluationRuns` row of which only one per period can be active, so a rerun never doubles them. Which accounts are revalued, the closing-rate source and whether entries auto-reverse are the accountant's policy and win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One foreign bank account, revaluation posted by an accountant with a helper report |
| Standard | Automatic month-end job, per-account and per-party lines, auto-reversal |
| Advanced | Many currencies and parties, preview and approval, re-run after reopen, consolidation translation |

## Rules

### Minimum — always, never cut

- Only monetary items are revalued: bank, cash, receivables, payables, foreign loans, marked by an `IsMonetary` flag on `Accounts` (`domains/accounting/chart-of-accounts.md`). Never inventory, fixed assets, equity, income or expense.
- Revaluation amount per account (and per party) = foreign balance × closing rate − current functional balance, computed in integers (`domains/accounting/multi-currency.md`); one rounding per item.
- The closing rate is stored with the entry (`Rate`, `RateSource`, `RateDate`); a missing closing rate → the job stops with a visible error, never uses an older rate silently.
- Gains post to `UnrealisedFxGain`, losses to `UnrealisedFxLoss` (or one `UnrealisedFx` account, per the accountant); never to the realised FX account.
- The revaluation entry is dated the period's last day in the tenant zone and must be posted before the period is closed (`domains/accounting/period-close.md`).

### Standard — adds

- `RevaluationRuns (Id, TenantId, PeriodId, Status, AsOf)` with a unique partial index on `(TenantId, PeriodId) WHERE "Status" = 'Posted'`; its entries use `SourceType = 'FxRevaluation'`, `SourceId = RunId`, Purpose `Revalue` and `Reverse`. The job is a background job safe to run twice (`backend/reliability/background-jobs.md`).
- Auto-reversal on the first day of the next period, so the next period starts from historical-rate balances and realised FX on settlement stays correct (`domains/accounting/multi-currency.md`).
- Lines carry `PartyId` for receivables and payables so the aged report can show revalued amounts per customer.
- Preview: the job first writes a `RevaluationRuns` row with computed lines in `Preview`; an accountant approves, then posting happens. Running preview again replaces the preview, not posted entries.
- Re-run after a reopen: the active run is set `Superseded` and its pair (revalue + reverse) reversed by new entries, then a new run posts a fresh pair, all in one transaction; never edited in place.

### Advanced — adds

- Revaluation by currency and account in one set-based query; lines merged per account, party and currency.
- Policy option "no auto-reversal" (cumulative method): revalue the difference between the new closing rate and the last revalued rate; stored per tenant, never mixed within a year.

## Edge cases

| Case | Expected behaviour |
|---|---|
| USD bank 10,000.00 booked at 485,000.00 EGP (48.50), closing rate 49.20 | Revalued to 492,000.00 EGP; unrealised gain 7,000.00 EGP on 31 March, reversed on 1 April |
| Customer pays the USD invoice in April at 49.40 | Realised FX computed against the original invoice rate, because the revaluation was reversed on 1 April |
| Foreign balance zero but functional balance 0.03 left from rounding | Revaluation clears the 0.03 to FX gain/loss; the account ends at zero in both |
| Closing rate missing for 31 March (holiday) | Latest rate within the stated age; none → job fails visibly, period close blocked |
| Job runs twice for March | The unique active-run index makes the second run a no-op that reports the existing run |
| March reopened, a USD bill added, re-run | Old pair reversed by new entries, new pair posted; March's closing `CloseVersion` increments |
| Inventory bought in USD | Not revalued |
| Old rows: foreign balances posted without `TxnAmountMinor` | Listed by the job as "cannot revalue"; the accountant fixes them by an entry; job does not guess |
| Data at 100×: 50k foreign customer balances over 5 years of lines | One grouped query `(AccountId, PartyId, Currency)` that reads closed periods from a per-currency period summary (`AccountPeriodBalances` plus `TxnMinor` and `Currency` in its key) and only the open period's lines through `JournalLines (TenantId, AccountId, Currency)`, never a scan of all history; lines inserted in batches; one entry per period |
| Run triggered for another tenant's period id, or by a user without the close role | Period looked up with the tenant filter → `404`; role checked on the server → `403`; rates come from the stored rate table, never the request |
| Twice / parallel: revaluation job and a foreign posting into March run at the same time | The job reads one snapshot and stores its `AsOf`; the close check sees a foreign posting in March after `AsOf` and blocks the close (409) until the run is repeated |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ComputeRevaluation(Tx: TTx, TenantId: string, PeriodEnd: string, Functional: string, Rates: Map<string, bigint>) {
  const Balances = await Tx.execute<{ AccountId: string; PartyId: string | null; Currency: string; TxnMinor: string; FunctionalMinor: string }>(sql`
    SELECT L."AccountId", L."PartyId", L."Currency",
      SUM(CASE WHEN L."DebitMinor" > 0 THEN L."TxnAmountMinor" ELSE -L."TxnAmountMinor" END) AS "TxnMinor",
      SUM(L."DebitMinor" - L."CreditMinor") AS "FunctionalMinor"
    FROM "JournalLines" L
    JOIN "JournalEntries" E ON E."Id" = L."EntryId" AND E."TenantId" = L."TenantId"
    JOIN "Accounts" A ON A."Id" = L."AccountId" AND A."TenantId" = L."TenantId"
    WHERE L."TenantId" = ${TenantId} AND E."Status" = 'Posted' AND E."EntryDate" <= ${PeriodEnd}::date
      AND A."IsMonetary" AND L."Currency" <> ${Functional}
    GROUP BY L."AccountId", L."PartyId", L."Currency"`)
  return Balances.flatMap((B) => {
    const Rate = Rates.get(B.Currency)
    if (Rate === undefined) throw new AppError("FX_RATE_MISSING", 422, { Currency: B.Currency })
    const Target = ToFunctional(BigInt(B.TxnMinor), Exponent(B.Currency), Exponent(Functional), Rate)
    const Diff = Target - BigInt(B.FunctionalMinor)
    return Diff === 0n ? [] : [{ AccountId: B.AccountId, PartyId: B.PartyId, Currency: B.Currency, DiffMinor: Diff }]
  })
}
```

Each non-zero diff becomes a line on the account (in its foreign `Currency` with `TxnAmountMinor = 0`, so the foreign balance is untouched and the next run sees the revalued functional balance) and an opposite line on the gain or loss account; the pair is posted through `PostDocument` with the run as `SourceId` (`domains/accounting/general-ledger.md`).

## Verify

- [ ] `[M]` Inventory and income accounts never appear in a revaluation run (`IsMonetary` false).
- [ ] `[S]` Running the March job twice leaves one revalue entry and one reversal.
- [ ] `[S]` After reversal on 1 April, paying a USD invoice posts realised FX against the original rate.
- [ ] `[S]` A missing closing rate blocks the run and the period close.
- [ ] `[A]` Re-run after reopen posts reversing entries for the old pair, then a new pair.

## Pitfalls

- **Revaluing by editing the original lines' functional amounts** → history rewritten, audit lost → new entries only.
- **No reversal next period** → realised FX on payment double counts the move → auto-reverse, or the cumulative method consistently.
- **Posting unrealised to the realised account** → tax and management reports mix the two → separate mappings.

## Related

`domains/accounting/multi-currency.md` · `domains/accounting/period-close.md` · `domains/accounting/general-ledger.md` · `backend/reliability/background-jobs.md` · `backend/data/money.md`
