# Owners' service charges

- **Situation:** a developer or facility manager charges unit owners in a compound or building for common services (رسوم الخدمات / مصاريف الصيانة السنوية): yearly budget, each unit's share by area, quarterly bills, the maintenance deposit (وديعة الصيانة) and its returns, unsold units paid by the developer, owners who sell mid-year, year-end true-up of actual vs budget, handing the fund to the owners' association (اتحاد الشاغلين); "العميل مستلمش لسه ليه بيدفع صيانة", "عايز مخالصة عشان ابيع".
- **Skip when:** rent from tenants of rented units (`domains/real-estate/rent-collection.md`), or a building where an owners' association already bills outside the app.
- **Decision:** the compound's approved yearly budget is apportioned once to every unit by chargeable area with the largest-remainder rule so shares sum to the budget exactly, unsold or not-yet-handed units falling to the developer; a job bills each period as rows unique per unit and period to the owner of record from the handover date, a change of owner splits the period by days, and the year-end true-up is billed as separate rows by the same shares; the maintenance deposit is a separate fund, never used to settle a unit's dues silently. Budget categories, billing frequency, late-fee and restriction rules and codes the owner or the association states win over these defaults; integer money, exact apportionment, the tenant filter and the separate fund are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One compound, a yearly charge per unit computed in a spreadsheet and recorded |
| Standard | Budgets and shares in the app, quarterly billing, ownership changes, clearance letters, true-up |
| Advanced | Many compounds and phases, maintenance-deposit investment, hand-over to the owners' association, reserve fund |

## Rules

### Minimum — always, never cut

- `ServiceChargeBudgets (TenantId, CompoundId, FiscalYear, Version, Status, TotalMinor)`, `Draft → Approved → Superseded`; an approved version is immutable (`409 BUDGET_LOCKED`); lines per category (security, cleaning, landscaping, common utilities, management fee, reserve contribution).
- `ServiceChargeShares (TenantId, BudgetId, UnitId, AreaM2x100, AnnualMinor)`, unique `(TenantId, BudgetId, UnitId)`, computed in the approval transaction by the largest-remainder rule; `SUM(AnnualMinor) = TotalMinor` checked before commit.
- `ServiceCharges (TenantId, UnitId, PayerPartyId, PeriodStart date, PeriodEnd date, Kind, AmountMinor, PaidMinor, Status)`, unique `(TenantId, UnitId, PeriodStart, Kind)`; `Kind` in `Regular`, `TrueUp`, `LateFee`. Charges are rows, never recomputed on read.
- The payer is the owner of record on each day; before the unit's handover sign-off date (`domains/real-estate/handover-snagging.md`), and for unsold units, the payer is the developer's own party.
- Payments allocate oldest open charge first with the unit's charges locked in due-date order (`domains/real-estate/rent-collection.md`); amounts `bigint` piasters; every query filters `TenantId`, and an owner reads only his own units.

### Standard — adds

- A daily job (Cairo day) bills the coming period: quarterly by default, `AnnualMinor ÷ 4` with the remainder on the last quarter, prorated by days for a partial period, rounded half-up once; one `INSERT … SELECT … ON CONFLICT DO NOTHING` per page of 1,000 units.
- Change of owner: on the registered transfer date, the open period is split by days into a charge for the old owner up to the day before and one for the new owner from that day; the old owner's paid excess is refunded or credited, never moved silently to the new owner.
- Clearance letter (مخالصة) for a resale or transfer: issued only when the unit has no open charges up to the transfer date; a transfer request with dues is `409 SERVICE_CHARGES_OUTSTANDING` unless a permitted user waives it with a reason (`domains/real-estate/contracts.md`).
- A budget revised mid-year applies from the next unbilled period; billed periods keep their amounts.
- Year-end true-up: actual common costs (posted expenses tagged to the compound's cost centre, `domains/accounting/cost-centres.md`) minus billed budget, apportioned by the same shares into `TrueUp` charges (deficit) or credits (surplus), after the owner or association approves; the remainder rule is the same.
- Late fees are one row per charge per rule after the grace days; restricting services for arrears (access cards, club entry) follows the owner's written policy; cutting essential utilities is not a default and is confirmed with the owner's lawyer.
- VAT or other tax on service charges is a dated rate row confirmed with the owner's accountant.

### Advanced — adds

- The maintenance deposit collected in the payment plan (`domains/real-estate/payment-plans.md`) sits in a `MaintenanceFund` liability per compound with a per-unit sub-ledger; investment returns are credited to the fund; spending from the fund is an approved entry with purpose.
- Hand-over to the owners' association transfers the fund balance and the per-unit breakdown by one approved entry; the legal requirements for forming the association and moving the deposit are confirmed with the owner's lawyer.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Budget 1,000,000.00 over three units of 100 م2 each | Each base 333,333.33 with 0.01 left; it goes to the lowest unit id (largest remainder, ties by id): 333,333.34 + 333,333.33 + 333,333.33, sum exact |
| Annual share 2,400,000.00; unit handed over Feb 10, Q1 = Jan 1–Mar 31 (90 days) | Feb 10–Mar 31 is 50 days: Q1 charge 333,333.33; Jan 1–Feb 9 billed to the developer |
| Unsold unit | Billed to the developer's party every period; never skipped |
| Owner transfers on May 16 in a quarter Apr 1–Jun 30 | Old owner Apr 1–May 15 (45 of 91 days), new owner May 16–Jun 30 (46 days); amounts sum to the quarter |
| Resale requested with one open quarter | `409 SERVICE_CHARGES_OUTSTANDING` with the open amount, unless waived with a reason |
| Budget raised in July, Q3 already billed | New shares from Q4 only; Q3 unchanged |
| True-up deficit of 600,000.00 | `TrueUp` charges by the same shares, summing to 600,000.00 exactly |
| Owner asks to settle arrears from his maintenance deposit | Not done by the billing job; needs an approved fund entry under the owner's policy |
| Billing job runs twice in one day | Unique `(TenantId, UnitId, PeriodStart, Kind)` with `ON CONFLICT DO NOTHING`: no duplicate charge |
| Owner opens a charge of another owner's unit | `404 CHARGE_NOT_FOUND` |
| Data at 100×: 40,000 units in one compound group | Shares computed in memory (40,000 bigint rows) and inserted 1,000 rows per statement (under PostgreSQL's 65,535 bind parameters) inside the approval transaction; billing pages 1,000 units per insert; open charges on partial index `("TenantId", "UnitId", "PeriodStart") WHERE "PaidMinor" < "AmountMinor"` |
| Twice / parallel: two cashiers record payments for one unit | Both lock the unit's charges in due-date order; neither pushes `PaidMinor` above `AmountMinor`; the rest becomes credit |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ApportionByArea(TotalMinor: bigint, Units: { UnitId: string; AreaM2x100: bigint }[]) {
  const TotalArea = Units.reduce((S, U) => S + U.AreaM2x100, 0n)
  if (TotalArea <= 0n) throw new AppError("VALIDATION_FAILED", 400, { Field: "AreaM2x100" })
  const Rows = Units.map((U) => ({ UnitId: U.UnitId, Base: (TotalMinor * U.AreaM2x100) / TotalArea, Rest: (TotalMinor * U.AreaM2x100) % TotalArea }))
  let Left = TotalMinor - Rows.reduce((S, R) => S + R.Base, 0n)
  const Order = [...Rows].sort((A, B) => (A.Rest === B.Rest ? (A.UnitId < B.UnitId ? -1 : 1) : A.Rest > B.Rest ? -1 : 1))
  const Extra = new Set<string>()
  for (const R of Order) { if (Left === 0n) break; Extra.add(R.UnitId); Left -= 1n }
  return Rows.map((R) => ({ UnitId: R.UnitId, AnnualMinor: R.Base + (Extra.has(R.UnitId) ? 1n : 0n) }))
}

export const ProrateByDays = (PeriodMinor: bigint, Days: number, PeriodDays: number) =>
  (PeriodMinor * BigInt(Days) * 2n + BigInt(PeriodDays)) / (BigInt(PeriodDays) * 2n)
```

`ApportionByArea` runs in the budget-approval transaction and its rows are inserted in chunks of 1,000 (one multi-row insert has at most 65,535 parameters); the leftover piasters (fewer than the number of units) go to the largest remainders, ties by unit id, so a re-run gives the same shares. The billing job uses `ProrateByDays` for partial periods; a split period computes the first part and gives the second part the rest, so the two always sum to the period amount.

## Verify

- [ ] `[M]` Shares of every approved budget sum exactly to its total.
- [ ] `[M]` No charge exists for an owner before the handover date of that unit.
- [ ] `[S]` A mid-period transfer yields two charges summing to the period amount.
- [ ] `[S]` A clearance letter is refused while any charge up to the transfer date is open.
- [ ] `[A]` The maintenance fund's per-unit sub-ledger sums to the fund account balance.

## Pitfalls

- **Rounding each share independently** → the compound bills a few pounds more or less than the budget → largest remainder.
- **Skipping unsold units** → owners pay the developer's share → developer party as payer.
- **Charging from the contract date** → owners billed for units they cannot use → from handover.

## Related

`domains/real-estate/rent-collection.md` · `domains/real-estate/handover-snagging.md` · `domains/real-estate/payment-plans.md` · `domains/real-estate/contracts.md` · `domains/accounting/cost-centres.md` · `backend/data/money.md`