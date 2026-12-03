# Doctor revenue share

- **Situation:** doctors paid a percentage of what they bring in (نسبة الدكتور) instead of or on top of a salary: 60% of consultations, 40% of procedures after materials, a fixed amount per operation, who bears a discount (the doctor or the clinic), shares on insured visits only when the insurer pays, a refund after the doctor was already paid, the monthly doctor statement (كشف حساب الدكتور), "my statement doesn't match my patients".
- **Skip when:** doctors are salaried employees with sales-style bonuses (`domains/hr/bonuses-commissions.md`); a marketplace taking a cut from independent providers (`domains/marketplace/commissions.md`).
- **Decision:** the share accrues on money collected, not on money billed: each payment allocation to an invoice line (patient cash, insurer remittance, refund as a negative allocation) moves the line's accrued share to `floor(FullShare × PaidOnLine ÷ LineTotal)` (exactly `FullShare` once the line is fully paid), writing one signed `DoctorShareEntries` row keyed by the allocation, where `FullShare` comes from the doctor's dated rule in force on the service date and the line's stored amounts. Monthly statements group entries by the Cairo month of collection, are approved by someone other than the preparer, and are paid through payouts; a refund after payout is a negative entry in a later statement, never an edit. Percentages, cost deductions, discount bearing and withholding tax are the owner's contract with each doctor and the accountant's ruling; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One rate per doctor on collected consultation fees, monthly statement |
| Standard | Rates per service category, fixed amounts, cost deductions, discount bearing, insurance, refunds, approvals |
| Advanced | Shares split between two doctors (surgeon and assistant), guaranteed minimums, advances against shares, withholding tax certificates |

## Rules

### Minimum — always, never cut

- Money in `bigint` piasters, rates in basis points, floor on the share (`backend/data/money.md`), unless the contract states another rounding.
- Each invoice line stores at billing time `DoctorId`, `ServiceCategoryId`, `ListMinor`, `TotalMinor` (after discount), `DirectCostMinor` (materials, lab fee) and `ServiceDate`; shares never read today's price list or today's rule for a past service.
- `DoctorShareRules(TenantId, DoctorId, ServiceCategoryId null, Kind: Percent | Fixed, Bps, FixedMinor, DeductCosts, DiscountBorne: Doctor | Clinic, ValidFrom date)`; the most specific rule valid on `ServiceDate` wins (doctor + category over doctor); a line with no rule accrues nothing and is listed for the owner.
- `DoctorShareEntries(TenantId, DoctorId, InvoiceLineId, AllocationId, AmountMinor signed, RuleId, CollectedOn date, StatementId null)`, unique `(TenantId, AllocationId, DoctorId)`, is append-only; the line keeps `PaidMinor` and `ShareAccruedMinor` changed only in the allocation's transaction by relative updates.
- A doctor sees only their own statement lines (`DoctorId` from the session, not the request); finance roles see all within their branches. Statements show invoice number, date, service and patient initials, never diagnoses. Another doctor's or tenant's statement id → `404`.

### Standard — adds

- `FullShare` for `Percent`: base = `TotalMinor` when the doctor bears discounts, `ListMinor` when the clinic does, minus `DirectCostMinor` when `DeductCosts`; `floor(base × Bps ÷ 10000)`, never below 0. For `Fixed`: `FixedMinor × Quantity`, capped at the line total unless the contract says otherwise.
- Insured lines accrue only from allocations that actually arrive: the patient's copay at the visit and the insurer's remittance later (`domains/healthcare/insurance-claims.md`); a rejected or written-off payer share never accrues.
- Refunds are negative allocations: the same formula moves the accrued share down and writes a negative entry, even after the statement that held the positive one was paid; it lands in the next statement.
- Statements: a job after the Cairo month closes creates one `DoctorStatements(TenantId, DoctorId, Period)` (unique) and attaches unassigned entries by a conditional update `WHERE "StatementId" IS NULL AND "CollectedOn" < period end`; status `Draft → Approved → Paid`, approver ≠ preparer; a negative total carries forward, never paid as a debt without the owner's rule.
- Withholding tax on doctors' professional fees and the payment method follow `domains/accounting/withholding-tax-egypt.md` and `domains/fintech/payouts.md`; rates come from the accountant as dated rows.

### Advanced — adds

- Split shares: a line may name several doctors with percentages summing to 10,000 bps; each gets an entry, the remainder on the first-named.
- Guaranteed minimum per month: a top-up entry in the statement when the sum is below the minimum, owner-approved.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Consultation 400.00, doctor 6000 bps, paid in full | One entry of 240.00 |
| Same consultation paid 150.00 now and 250.00 next week | Entries `floor(24000 × 15000 ÷ 40000) = 9000` then `24000 − 9000 = 15000`; total exactly 240.00 |
| 30% discount given, `DiscountBorne = Clinic` | Base is the list price 400.00; share 240.00 although 280.00 was collected |
| Procedure 1,000.00 with 300.00 materials, 4000 bps, `DeductCosts` | Base 700.00; share 280.00 |
| Insured visit 500.00: patient copay 100.00 now, insurer pays 350.00 of 400.00 two months later | Accrues on 100.00 at the visit, on 350.00 when the remittance is allocated; the rejected 50.00 never accrues; the line never reaches `FullShare` |
| Full refund of a paid visit after the doctor's statement was paid | Negative entry of the whole accrued share in the next statement |
| Rule changes from 6000 to 5000 bps on the 15th; service on the 14th, paid on the 16th | 6000 bps (rule on the service date) |
| Doctor A requests doctor B's statement, or one of another tenant | `404 NOT_FOUND` |
| Data at 100×: 400 doctors, 3M allocations a month | One entry per allocation inserted in the payment transaction; statement job attaches entries per doctor with one `UPDATE … WHERE "StatementId" IS NULL` on index `(TenantId, DoctorId, CollectedOn) WHERE "StatementId" IS NULL` |
| Twice / parallel: two payments on the same invoice line at once | The line row is updated relatively under its lock; each allocation sees the other's `PaidMinor`; the two entries sum to the right share; unique `(TenantId, AllocationId, DoctorId)` stops a retried payment from accruing twice |
| Twice / parallel: the statement job runs twice for a month | Unique `(TenantId, DoctorId, Period)`; entries already attached are skipped by `StatementId IS NULL` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function FullShare(L: { ListMinor: bigint; TotalMinor: bigint; DirectCostMinor: bigint; Quantity: number }, R: { Kind: "Percent" | "Fixed"; Bps: bigint; FixedMinor: bigint; DeductCosts: boolean; DiscountBorne: "Doctor" | "Clinic" }) {
  if (R.Kind === "Fixed") { const F = R.FixedMinor * BigInt(L.Quantity); return F < L.TotalMinor ? F : L.TotalMinor }
  const Base = (R.DiscountBorne === "Clinic" ? L.ListMinor : L.TotalMinor) - (R.DeductCosts ? L.DirectCostMinor : 0n)
  return Base <= 0n ? 0n : (Base * R.Bps) / 10_000n
}

export async function AccrueForAllocation(Tx: TTx, TenantId: string, A: { Id: string; InvoiceLineId: string; AmountMinor: bigint; CollectedOn: string }) {
  const [Line] = await Tx.select().from(InvoiceLines).where(and(eq(InvoiceLines.TenantId, TenantId), eq(InvoiceLines.Id, A.InvoiceLineId))).for("update")
  if (!Line) throw new AppError("NOT_FOUND", 404)
  const Rule = await RuleOn(Tx, TenantId, Line.DoctorId, Line.ServiceCategoryId, Line.ServiceDate)
  const NewPaid = Line.PaidMinor + A.AmountMinor
  if (NewPaid < 0n || NewPaid > Line.TotalMinor) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: NewPaid < 0n ? "too_small" : "too_big" }])
  const Full = Rule ? FullShare(Line, Rule) : 0n
  const Target = NewPaid === Line.TotalMinor ? Full : (Full * NewPaid) / Line.TotalMinor
  const Delta = Target - Line.ShareAccruedMinor
  await Tx.update(InvoiceLines).set({ PaidMinor: sql`${InvoiceLines.PaidMinor} + ${A.AmountMinor}`, ShareAccruedMinor: sql`${InvoiceLines.ShareAccruedMinor} + ${Delta}` })
    .where(and(eq(InvoiceLines.TenantId, TenantId), eq(InvoiceLines.Id, Line.Id)))
  if (Delta !== 0n && Rule) await Tx.insert(DoctorShareEntries).values({ TenantId, DoctorId: Line.DoctorId, InvoiceLineId: Line.Id, AllocationId: A.Id, AmountMinor: Delta, RuleId: Rule.Id, CollectedOn: A.CollectedOn })
  return Delta
}
```

It runs inside the payment, remittance or refund transaction that inserts the allocation (whose unique id makes a retry a no-op before this is reached). `TotalMinor` here is the amount the line can collect from all payers; a zero-total line accrues nothing and is skipped by the caller. Typechecked against drizzle-orm 0.44.7 (tables and `RuleOn` as stubs); the 150.00 + 250.00 row was run and gives 9000 + 15000.

Other stacks: the same "move accrued to target" rule makes partial payments and refunds exact without rounding drift.

## Verify

- [ ] `[M]` For any sequence of partial payments that completes a line, the doctor's entries sum to `FullShare` exactly (property test).
- [ ] `[M]` A doctor cannot read another doctor's statement (404).
- [ ] `[S]` A refund after payout produces a negative entry in the next statement.
- [ ] `[S]` A rejected insurer share never accrues.
- [ ] `[A]` Split shares between two doctors sum to the line's full share.

## Pitfalls

- **Share on billed amounts** → doctors paid for invoices never collected → accrue on allocations.
- **Recomputing past months with the current rule** → statements change after payment → rule on the service date, entries frozen.
- **Proportional share per payment rounded independently** → piasters lost or gained on every split payment → move accrued to a target.
- **Editing a paid statement for a refund** → the paid amount and the record disagree → negative entry later.

## Related

`domains/healthcare/visit-billing.md` · `domains/healthcare/insurance-claims.md` · `domains/fintech/payouts.md` · `domains/accounting/withholding-tax-egypt.md` · `backend/data/money.md` · `backend/data/effective-dating.md`
