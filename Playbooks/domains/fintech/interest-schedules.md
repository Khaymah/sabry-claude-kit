# Interest and repayment schedules

- **Situation:** a lending product needs its repayment table: flat vs declining balance ("فايدة ثابتة ولا متناقصة"), monthly or weekly installments, the effective rate to disclose, interest for a broken first period, daily accrual, early settlement amount, a variable rate that changes mid-loan, "القسط طالع بقرش زيادة".
- **Skip when:** an interest-free split with no rate at all (`domains/fintech/installments.md` alone); a third-party BNPL provider computes the schedule (`domains/fintech/bnpl-providers.md`). Storing, paying and allocating installments is `domains/fintech/installments.md`; this file is the arithmetic that fills it.
- **Decision:** a schedule is computed once at approval by a named pure function (`Flat`, `DecliningAnnuity` or `DecliningEqualPrincipal`) from integer piasters and an integer rate in basis points per year, using exact `bigint` rational arithmetic with one rounding rule (half-up per installment by default) and the rounding remainder placed on the last installment unless the owner names another; the result is stored as rows and never recomputed. Rates, ceilings, disclosure format and whether the product charges interest at all are dated configuration confirmed with the owner's lawyer and compliance officer; the method, rounding rule and remainder position the owner or contract states win, while integer arithmetic and stored schedules stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One product, fixed rate, one method, monthly installments |
| Standard | Declining balance, weekly or monthly, broken first period, early settlement, effective-rate disclosure |
| Advanced | Variable rates, daily accrual at end of day, re-amortisation after prepayment, several products and day counts |

## Rules

### Minimum — always, never cut

- Inputs: `PrincipalMinor` positive `bigint` (at most 15 digits), `AnnualRateBps` integer `>= 0` (2,400 = 24%), `Count` integer 1–360, `PeriodsPerYear` from the product (12 monthly, 52 weekly, 26 biweekly). Anything else is `400 VALIDATION_FAILED` with `Details` on the field.
- No `number`, `Math.pow` or floats anywhere in money: the annuity payment is the exact fraction `P·a·(b+a)^n / (b·((b+a)^n − b^n))` with `a = AnnualRateBps`, `b = 10,000 × PeriodsPerYear`, computed in `bigint` and rounded once.
- Rounding rule is named in code (`HalfUp` by default) and applied per installment: interest per period, the payment once. The last installment takes whatever makes `SUM(PrincipalMinor) = Principal` exactly; the owner may name the first instead.
- Store each installment's `PrincipalMinor` and `AmountMinor` (interest = their difference) plus `Method`, `AnnualRateBps`, `RateTableVersion` and `RoundingRule` on the loan (`domains/fintech/installments.md`). Paid or past rows are never recomputed from today's rate.
- Interest at rate 0 is the plain split: `Principal / Count` floored, remainder on the last installment.
- The rate offered comes from a dated `RateTables (ProductId, Tier, AnnualRateBps, EffectiveFrom)` row read at approval and stored on the loan, never from the request body.
- Whether the product may charge interest, under which name and up to which ceiling (Civil Code limits, CBE or FRA rules for the licence held) is a dated `LendingRules` row confirmed with the lawyer; code refuses a rate above the configured ceiling with `409 RATE_ABOVE_CEILING`.
- Interest versus fee versus profit margin (Murabaha-style cost-plus) is a **product decision** for the owner and their Sharia or legal adviser; the code supports a fixed contracted margin with no compounding late interest when the product is declared that way.

### Standard — adds

- `Flat`: total interest = `HalfUp(P × Bps × n, 10,000 × PeriodsPerYear)`; principal and interest each split evenly, floored, remainders on the last installment. The UI also shows the effective annual rate, because a flat 24% on a 12-month loan is about 41.7% as a nominal annual rate (monthly IRR × 12) and about 50.7% compounded.
- Effective annual rate (APR) is computed for display only, by bisection on the stored cash flows with `number`, shown to one decimal, never fed back into money.
- Broken first period: the first installment's interest is `DailyInterest(Balance, Bps, Days, DaysInYear)` for the actual days from disbursement to the first due date, in place of one period's interest, with the product's day count (`Actual365` default; `Actual366` in leap years only when the contract says); the principal part is unchanged and the difference is never spread over later rows.
- Due dates follow `domains/fintech/installments.md` (anchored to the start day, clamped to month end); weekly products step 7 calendar days, holidays handled by the owner's rule.
- Early settlement quote = unpaid principal + interest accrued to the settlement date + fees incurred + any prepayment fee in the contract; it expires end of the Cairo day and is re-checked inside the settlement transaction (`409 PAYOFF_QUOTE_STALE`).
- Penalty on late installments is a separate fee row (`domains/fintech/installments.md`, `domains/fintech/collections-delinquency.md`), not extra interest compounded into the schedule, unless the contract and the lawyer say otherwise.

### Advanced — adds

- Variable rate: a new `RateTables` row with `EffectiveFrom`; on that date the job re-amortises only the remaining principal over the remaining count from the next unpaid installment, closing old rows and writing new ones (`domains/fintech/installments.md` reschedule), with the old and new rates stored.
- Daily accrual for the books runs in the end-of-day job (`domains/fintech/end-of-day-cutoffs.md`): accrued-to-date = `DailyInterest(balance, rate, days since last due date)` recomputed from the start of the period, posting only the difference, so rounding never drifts.
- A partial prepayment either shortens the term or lowers the payment (the contract states which), by the same re-amortisation.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 100,000.00 EGP, 24%/year declining, 12 monthly | Payment 9,455.96; first interest 2,000.00; last installment 9,455.97 takes the remainder; principal rows sum to exactly 10,000,000 piasters |
| 1,000.00 EGP, 24%/year declining, 3 monthly | 346.75, 346.75, 346.77; interest 20.00, 13.47, 6.80 |
| Same 100,000.00 flat 24% for 12 months | Total interest 24,000.00; installments 10,333.33 × 11 and 10,333.37 last; effective rate shown beside it |
| Rate 0 on 1,000.00 over 3 | 333.33, 333.33, 333.34; no division by zero in the annuity formula |
| Principal 999,999,999,999,999 piasters, 30%, 60 months | `bigint` throughout, no overflow; principal sums exactly; `Number()` never touches an amount |
| Rate above the dated ceiling row, or `Count` 0, 361 or 2.5 | `409 RATE_ABOVE_CEILING`; `400 VALIDATION_FAILED` on `Count` |
| Disbursed Jan 31, first due Feb 28, 28 days broken period | First installment carries 28 days of interest by the stated day count; later ones are full periods |
| Rate table changes the day after approval | The loan keeps the rate and `RateTableVersion` it was approved with; only new loans use the new row |
| Attacker: borrows 1.00 EGP many times so per-installment interest rounds to zero, or splits one loan across several accounts | Product minimum principal and minimum interest per loan; one active loan per product per identity (keyed national ID hash, across accounts); a quote request replayed returns the stored schedule, never a new rate |
| Data at 100×: 50,000 schedules generated in a morning disbursement run | Pure function, under 1 ms each for 60 rows; rows inserted in one multi-row insert per loan inside its own transaction; no rate lookup per row |
| Twice / parallel: approval retried with the same idempotency key while the first is generating | Unique `(TenantId, PlanId, Number)` on `Installments` and the loan's guarded `Approved → Scheduled` update: one schedule; the retry returns it |
| Old loans computed with floats before this rule | Stored rows stay as issued; a report lists loans whose rows do not sum to the principal for the owner to correct by an adjustment, never by regeneration |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TLine = { Number: number; PrincipalMinor: bigint; InterestMinor: bigint; AmountMinor: bigint }

const HalfUp = (N: bigint, D: bigint) => (2n * N + D) / (2n * D)

function AssertInputs(Principal: bigint, AnnualBps: bigint, Count: number) {
  if (Principal <= 0n || Principal > 999_999_999_999_999n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "PrincipalMinor", Code: "out_of_range" }])
  if (AnnualBps < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AnnualRateBps", Code: "out_of_range" }])
  if (!Number.isInteger(Count) || Count < 1 || Count > 360) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Count", Code: "out_of_range" }])
}

export function DecliningAnnuity(Principal: bigint, AnnualBps: bigint, Count: number, PeriodsPerYear: bigint): TLine[] {
  AssertInputs(Principal, AnnualBps, Count)
  const B = 10_000n * PeriodsPerYear
  const N = BigInt(Count)
  const Growth = (B + AnnualBps) ** N
  const Payment = AnnualBps === 0n ? Principal / N : HalfUp(Principal * AnnualBps * Growth, B * (Growth - B ** N))
  const Lines: TLine[] = []
  let Balance = Principal
  for (let I = 1; I <= Count; I++) {
    const Interest = HalfUp(Balance * AnnualBps, B)
    const Part = I === Count ? Balance : Payment - Interest < Balance ? Payment - Interest : Balance
    Lines.push({ Number: I, PrincipalMinor: Part, InterestMinor: Interest, AmountMinor: Part + Interest })
    Balance -= Part
  }
  return Lines
}

export function Flat(Principal: bigint, AnnualBps: bigint, Count: number, PeriodsPerYear: bigint): TLine[] {
  AssertInputs(Principal, AnnualBps, Count)
  const N = BigInt(Count)
  const TotalInterest = HalfUp(Principal * AnnualBps * N, 10_000n * PeriodsPerYear)
  return Array.from({ length: Count }, (_, I) => {
    const Last = I === Count - 1
    const Part = Last ? Principal - (Principal / N) * (N - 1n) : Principal / N
    const Interest = Last ? TotalInterest - (TotalInterest / N) * (N - 1n) : TotalInterest / N
    return { Number: I + 1, PrincipalMinor: Part, InterestMinor: Interest, AmountMinor: Part + Interest }
  })
}

export const DailyInterest = (Balance: bigint, AnnualBps: bigint, Days: number, DaysInYear: 365 | 366) =>
  HalfUp(Balance * AnnualBps * BigInt(Days), 10_000n * BigInt(DaysInYear))
```

The rows go into `Installments` (`domains/fintech/installments.md`) with `AmountMinor` and `PrincipalMinor`; the loan stores `Method`, `AnnualRateBps`, `RateTableVersion` and `RoundingRule`. Verified by running: the edge-row figures above come from these functions.

Other stacks: Python `int` and C# `BigInteger` hold the same fraction; never `decimal` powers or `Math.Pow`.

## Verify

- [ ] `[M]` For 1,000 random (principal, rate, count) triples, principal rows sum exactly to the principal and no row is negative.
- [ ] `[M]` `grep -nE "Math\.pow|parseFloat|toFixed|Number\(" ` over the schedule module finds nothing on amounts.
- [ ] `[M]` A rate above the ceiling row returns `409 RATE_ABOVE_CEILING`.
- [ ] `[S]` 100,000.00 at 24% declining over 12 months gives 9,455.96 and a last row of 9,455.97.
- [ ] `[S]` A payoff quote from yesterday is refused with `409 PAYOFF_QUOTE_STALE`.
- [ ] `[A]` A rate change re-amortises only unpaid rows; paid rows and allocations are unchanged.

## Pitfalls

- **`P * r / (1 - Math.pow(1 + r, -n))` in floats** → payments off by a piaster on some terms, totals never tie → exact `bigint` fraction, one rounding.
- **Rounding every installment and letting the last one equal the others** → principal short or over by a few piasters → remainder on the named installment.
- **Quoting a flat rate as if it were the annual cost** → misleading disclosure → show the effective rate beside it.
- **Recomputing the schedule on every read** → a rate-table edit silently changes old loans → store rows at approval.

## Related

`domains/fintech/installments.md` · `domains/fintech/credit-limits.md` · `domains/fintech/microfinance-loans.md` · `domains/fintech/collections-delinquency.md` · `domains/fintech/end-of-day-cutoffs.md` · `backend/data/money.md` · `backend/data/effective-dating.md`
