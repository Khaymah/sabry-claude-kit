# Fixed assets and depreciation

- **Situation:** "الاصول الثابتة", asset register, monthly depreciation ("الاهلاك"), straight-line or declining balance, asset bought mid-month, selling or scrapping an asset, changing useful life, net book value.
- **Skip when:** assets are tracked only for inventory or maintenance (no books), or the accountant depreciates in the external system.
- **Decision:** each asset stores cost, salvage, useful life in months, method and a start convention, and depreciation is a generated schedule of per-period rows posted by an idempotent monthly job (unique per asset and period) through the general ledger; the final period takes the remainder so accumulated depreciation lands exactly on cost − salvage, and disposal depreciates up to the disposal date, then removes cost and accumulated depreciation and posts the gain or loss. Method, convention and asset categories the accountant chose win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A small register, straight-line, monthly entry |
| Standard | Categories with defaults, conventions, disposal, life changes, schedules |
| Advanced | Declining balance, separate tax book, revaluation or impairment, asset transfers between branches |

## Rules

### Minimum — always, never cut

- `FixedAssets (Id, TenantId, CategoryId, Name, CostMinor, SalvageMinor, UsefulLifeMonths, Method, InServiceDate date, Convention, Status, DisposedOn, Version)` with `CHECK ("CostMinor" > 0 AND "SalvageMinor" >= 0 AND "SalvageMinor" <= "CostMinor" AND "UsefulLifeMonths" > 0)`.
- `DepreciationLines (Id, TenantId, AssetId, PeriodId, AmountMinor, EntryId)` unique `(TenantId, AssetId, PeriodId)`; posting a period twice is a no-op.
- Straight-line monthly amount = `(Cost − Salvage) / Life` in integers; earlier months take the floor, the last month takes the remainder, so the total equals cost − salvage exactly (`backend/data/money.md` allocation).
- Accumulated depreciation never exceeds cost − salvage; a run for a fully depreciated asset posts nothing.
- Depreciation posts debit `DepreciationExpense`, credit `AccumulatedDepreciation` (the category's mapped accounts), dated the last day of the period in the tenant zone (`domains/accounting/general-ledger.md`).
- Tenant filter on every query; amounts validated at the edge as positive integer minor units.

### Standard — adds

- Convention per tenant or category (default "half-month": in service on day 1–15 → that month counts in full; day 16 or later → start next month); alternative "daily pro-rata" (first month × days in service ÷ days in month). The chosen convention is stored on the asset, so a later policy change does not alter it.
- Disposal (sale or scrap) on date D: depreciate up to D by the same convention (disposed day 1–15 → no depreciation that month; 16+ → full month), then post: debit `AccumulatedDepreciation` (all of it), debit Bank/Receivable (proceeds), credit asset cost, and the difference to `GainOnDisposal` or `LossOnDisposal`. Status `Disposed`; no more lines.
- Useful life or salvage change: prospective only; remaining net book value minus salvage spread over remaining months; past lines unchanged; audited (`backend/data/audit-log.md`).
- The monthly run is a background job per tenant and period (`backend/reliability/background-jobs.md`), runs before period close and is one of its checks (`domains/accounting/period-close.md`).
- An asset added with an in-service date in a closed period gets catch-up depreciation for the missed months in the first open period, as one line marked `CatchUp`.
- Category defaults (life, method, accounts) prefill new assets; changing a category's default does not change existing assets.

### Advanced — adds

- Declining balance: rate × opening NBV per period, switching to straight-line when that gives more, never below salvage.
- Separate tax book with its own life and rates per the tax rules the accountant supplies; tax lines never post to the general ledger.
- Partial disposal and transfer between branches move a proportion of cost and accumulated depreciation; the asset keeps its history.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cost 100,000.00, salvage 10,000.00, 36 months | 2,500.00 per month; 36 × 2,500.00 = 90,000.00 |
| Cost 10,000.00, salvage 0, 36 months | 277.77 for 35 months, last month 278.05; total 10,000.00 |
| In service 15 March (half-month) | March counts; first line dated 31 March |
| In service 16 March (half-month) | First line dated 30 April |
| In service 10 March, daily pro-rata | March = monthly × 22 ÷ 31, rounded once; the last month absorbs the rounding |
| Sold on 20 June for 50,000.00 with NBV 47,500.00 after June's depreciation | 2,500.00 gain on disposal; asset cost and accumulated cleared |
| Life extended from 36 to 48 months after 12 months | Remaining depreciable amount over the remaining 36 months; past lines unchanged |
| Asset entered on 5 May with in-service 10 January, Jan–Apr closed | One catch-up line in May for January–April plus May's regular line |
| Old rows: assets imported with accumulated depreciation and no schedule | Opening `DepreciationLines` row at go-live for the imported accumulated amount; schedule continues from there |
| Data at 100×: 50k assets, monthly run | One set-based insert of lines for all active assets with `ON CONFLICT DO NOTHING`, one summarised journal entry per category and account |
| Disposal request for another tenant's asset id, or proceeds of `-5` or `1e20` | Asset looked up with the tenant filter → `404`; proceeds validated as a non-negative integer below `Number.MAX_SAFE_INTEGER` → `400` |
| Twice / parallel: the monthly job runs twice or a person clicks "run depreciation" during it | Unique `(TenantId, AssetId, PeriodId)` with `ON CONFLICT DO NOTHING`, plus a `singletonKey` per tenant and period on a queue created with a `singleton` or `exclusive` policy; the second inserts nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function MonthlyAmount(CostMinor: bigint, SalvageMinor: bigint, LifeMonths: number, MonthIndex: number, AlreadyMinor: bigint): bigint {
  const Depreciable = CostMinor - SalvageMinor
  if (AlreadyMinor >= Depreciable) return 0n
  if (MonthIndex >= LifeMonths - 1) return Depreciable - AlreadyMinor
  const Base = Depreciable / BigInt(LifeMonths)
  return Base > Depreciable - AlreadyMinor ? Depreciable - AlreadyMinor : Base
}

export function FirstDepreciationMonth(InServiceDate: string): string {
  const [Year, Month, Day] = InServiceDate.split("-").map(Number)
  if (Day <= 15) return `${Year}-${String(Month).padStart(2, "0")}`
  const NextYear = Month === 12 ? Year + 1 : Year
  const NextMonth = Month === 12 ? 1 : Month + 1
  return `${NextYear}-${String(NextMonth).padStart(2, "0")}`
}

export function DisposalLines(Asset: TAsset, AccumulatedMinor: bigint, ProceedsMinor: bigint, Accounts: TAssetAccounts) {
  const Nbv = Asset.CostMinor - AccumulatedMinor
  const Result = ProceedsMinor - Nbv
  return [
    { AccountId: Accounts.Accumulated, DebitMinor: AccumulatedMinor, CreditMinor: 0n },
    { AccountId: Accounts.Proceeds, DebitMinor: ProceedsMinor, CreditMinor: 0n },
    { AccountId: Accounts.Cost, DebitMinor: 0n, CreditMinor: Asset.CostMinor },
    Result >= 0n
      ? { AccountId: Accounts.Gain, DebitMinor: 0n, CreditMinor: Result }
      : { AccountId: Accounts.Loss, DebitMinor: -Result, CreditMinor: 0n },
  ].filter((L) => L.DebitMinor > 0n || L.CreditMinor > 0n)
}
```

`InServiceDate` is a `date` string (`YYYY-MM-DD`), so no time zone can shift the day. After a life or salvage change, `MonthlyAmount` runs on a new schedule segment: `CostMinor − SalvageMinor` replaced by the remaining net book value minus the new salvage, `LifeMonths` by the remaining months, `MonthIndex` and `AlreadyMinor` restarting at 0.

## Verify

- [ ] `[M]` For random cost, salvage and life, the sum of all lines equals cost − salvage exactly.
- [ ] `[M]` Running the same period twice adds no lines and no entries.
- [ ] `[S]` Day 15 vs day 16 start dates give different first months under the half-month convention.
- [ ] `[S]` Disposal entry balances and leaves the asset's cost and accumulated accounts at zero for that asset.
- [ ] `[A]` The tax book never posts to the general ledger.

## Pitfalls

- **Monthly amount rounded half-up every month** → total exceeds cost − salvage → floor plus remainder in the last month.
- **Recomputing past lines after a life change** → closed periods change → prospective only.
- **Disposal without depreciating the final month** → gain or loss misstated → depreciate to the disposal date first.

## Related

`domains/accounting/general-ledger.md` · `domains/accounting/period-close.md` · `domains/accounting/chart-of-accounts.md` · `backend/data/money.md` · `backend/reliability/background-jobs.md`
