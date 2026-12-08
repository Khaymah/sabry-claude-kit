# School fees and installments

- **Situation:** term or yearly fees (مصاريف الدراسة), paying in installments (اقساط), sibling discount (خصم الاخوات), scholarships, late fees (غرامة تاخير), bus and books fees, refund when a student withdraws mid-year, "the parent paid part of the installment".
- **Skip when:** fees are collected outside the system and only marked paid; or a generic installment product (`domains/fintech/installments.md`) already covers it with no school rules.
- **Decision:** each student gets a fee schedule generated once per academic year from the fee structure of their grade, with discounts (sibling, scholarship) computed at generation and stored as their own lines; payments are rows allocated to the oldest due installment first, by the allocation rules of `domains/fintech/installments.md`; a withdrawal refund is computed from what was actually paid under the stored refund policy, never from the list fee. Fee amounts and the rules the owner or the project already uses win; sibling-discount order and rates, late fees and withdrawal refund tiers are the school's written policy stored as data, and the values in this file are examples, never defaults to ship.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One fee per year, paid in full or marked paid by the accountant |
| Standard | Installments, sibling discount, partial payments, late fees, withdrawal refunds |
| Advanced | Online payment by parents, several fee types with separate refund rules, scholarships with conditions, mid-year transfers between grades |

## Rules

### Minimum — always, never cut

- Money in `bigint` piasters (`backend/data/money.md`); every query filters by `TenantId` (school) and the user's scope; parents see only their linked children (`domains/education/parent-portal.md`).
- `FeeStructures(AcademicYear, GradeId, FeeType, AmountMinor, Refundable, Version)` are the price list; a student's `FeeLines` copy the amounts when generated. Changing the price list never changes a generated schedule.
- Payments are rows: `Payments(TenantId, Id, StudentId null, ApplicationId null, AmountMinor, Currency, Method, ReceivedAt)` with `CHECK ("StudentId" IS NOT NULL OR "ApplicationId" IS NOT NULL)`; a seat deposit paid before the student exists carries only `ApplicationId` and gets its `StudentId` at enrollment (`domains/education/admissions-applications.md`); only rows with a `StudentId` are allocated. Installments store `AmountMinor` and cached `PaidMinor` changed only in the payment's transaction. The allocated amount is read from the payment row (positive, loaded by `TenantId` and the student), never from the request; an accountant's cash entry is validated as an integer from 1 to 10^10 piasters.
- The academic year runs on dates in `Africa/Cairo` (e.g. 2026-09-01 to 2027-06-30); "due today" compares `date` columns with the Cairo date.

### Standard — adds

- Installment splits use the remainder rule from `backend/data/money.md` (default: remainder on the last installment). Schedule generation is idempotent: unique `(TenantId, StudentId, AcademicYear)` on the schedule.
- Sibling discount: siblings are students linked to the same family (`FamilyId`) and enrolled in the same year; ranking and rates come from the school's policy row (example policy: by birth date, eldest pays full, 2nd gets the 2nd rate, 3rd and later the 3rd rate; some schools rank youngest first or by enrollment date). Stored as a negative `FeeLine` with the rule and rank used. Applies to the fee types the policy names (usually tuition, not bus or books).
- A sibling withdrawing later does not re-rank or re-price the others in the same year unless the owner's policy says so; if it does, the change is an adjustment line, never an edit of past lines.
- Allocation follows `domains/fintech/installments.md`: oldest `DueDate` first, installments locked in that order, allocation rows with unique `(TenantId, PaymentId, InstallmentId)`, and a payment that already has allocation rows is returned as processed. This file adds only the school rules.
- Late fee: one `InstallmentCharges` row per installment and kind (unique `(TenantId, InstallmentId, Kind)`, `Kind = 'LateFee'`), charged by a daily job after `DueDate + GraceDays`; waiving it is a reversing row with an approver.
- Withdrawal refund: policy as data, tiers by date, loaded from the school's written policy; there is no built-in default (example policy only: before term start → all refundable fees minus an admin fee; first 2 weeks → 50% of the term's tuition; later → nothing for the current term, future terms fully). Computed on the paid amount per refundable line, capped at what was paid, created through `domains/billing/refunds.md`. Unpaid future installments are cancelled, not refunded.

### Advanced — adds

- Online parent payments through `domains/payments-egypt/gateway-checkout.md` or Fawry codes per installment, with idempotency per installment.
- Conditional scholarships (keep GPA above X) re-evaluated per term by an explicit admin action, producing adjustment lines.
- Mid-year grade transfer: the old schedule's unused part is credited, a new schedule from the new grade's structure starts from the transfer date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tuition 45,000.00 EGP in 4 installments | 11,250.00 × 4; with 45,000.01: 11,250.00 × 3 + 11,250.01 |
| Three siblings, the eldest withdraws in November | The other two keep their ranks and discounts for this year; next year's schedules rank them again |
| Twins born the same day | Tie broken by the owner's rule or by student id, stated once, so the result is stable |
| Parent pays 5,000 when 11,250 is due | Installment `PartiallyPaid`, `PaidMinor` 500000; late fee, if any, applies per policy to the unpaid part or the whole installment, as configured |
| Payment larger than everything due | Applied to future installments in order; beyond the schedule total → 409 `OVERPAYMENT` |
| Late-fee job runs twice on the same day | Unique `(TenantId, InstallmentId, Kind)` on `InstallmentCharges`: the second insert is `ON CONFLICT DO NOTHING`, one fee |
| Due date 2026-10-31, payment at 23:30 Cairo on the 31st (21:30 UTC) | On time: compared with the Cairo date of `PaidAt` |
| Withdrawal on day 10 of the term under the example policy, tuition paid 22,500 for the term, bus paid 3,000 non-refundable | Refund 50% of paid term tuition = 11,250; bus 0; future installments cancelled |
| Fee structure raised after schedules were generated | Existing schedules unchanged; a deliberate "regenerate" by an admin creates adjustment lines with an audit entry |
| Old students with no `FamilyId` | Sibling discount not applied automatically; admin links families, then a reviewed adjustment run applies it from the link date |
| Data at 100×: 20,000 students, daily overdue job | Scans a partial index on open installments `(TenantId, DueDate) WHERE "PaidMinor" < "AmountMinor"`, pages by id, inserts fees in batches with `ON CONFLICT DO NOTHING` |
| Parent pays or reads fees for a student id they are not linked to, or another school's student | `404`; the student is resolved through the guardian link and `TenantId`, nothing allocated |
| Twice / parallel: parent pays online while the accountant records cash for the same installment | Both lock the student's installments in due-date order; allocations never exceed amounts; the extra becomes credit or 409 per the owner's rule |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SiblingDiscountBps(Rank: number, Policy: { SecondBps: bigint; ThirdPlusBps: bigint }) {
  if (Rank <= 1) return 0n
  return Rank === 2 ? Policy.SecondBps : Policy.ThirdPlusBps
}

export async function AllocatePayment(Ctx: TCtx, StudentId: string, PaymentId: string) {
  return db.transaction(async (Tx) => {
    const [Payment] = await Tx.select({ AmountMinor: Payments.AmountMinor }).from(Payments)
      .where(and(eq(Payments.TenantId, Ctx.TenantId), eq(Payments.Id, PaymentId), eq(Payments.StudentId, StudentId)))
    if (!Payment || Payment.AmountMinor <= 0n) throw new AppError("NOT_FOUND", 404)
    const Open = await Tx.select().from(Installments)
      .where(and(eq(Installments.TenantId, Ctx.TenantId), eq(Installments.StudentId, StudentId), lt(Installments.PaidMinor, Installments.AmountMinor)))
      .orderBy(Installments.DueDate, Installments.Id).for("update")
    const [Done] = await Tx.select({ Id: PaymentAllocations.Id }).from(PaymentAllocations)
      .where(and(eq(PaymentAllocations.TenantId, Ctx.TenantId), eq(PaymentAllocations.PaymentId, PaymentId))).limit(1)
    if (Done) return
    let Left = Payment.AmountMinor
    for (const I of Open) {
      if (Left === 0n) break
      const Take = I.AmountMinor - I.PaidMinor < Left ? I.AmountMinor - I.PaidMinor : Left
      await Tx.insert(PaymentAllocations).values({ TenantId: Ctx.TenantId, PaymentId, InstallmentId: I.Id, AmountMinor: Take })
      await Tx.update(Installments).set({ PaidMinor: sql`${Installments.PaidMinor} + ${Take}` }).where(and(eq(Installments.TenantId, Ctx.TenantId), eq(Installments.Id, I.Id)))
      Left -= Take
    }
    if (Left > 0n) throw new AppError("OVERPAYMENT", 409, { ExtraMinor: String(Left) })
  })
}
```

The sibling rank is computed once at schedule generation and stored on the discount line with the policy version.

Other stacks: same ordering, lock and allocation rows; decimal types only if the project already stores money that way.

## Verify

- [ ] `[M]` Raising the fee structure leaves generated schedules unchanged.
- [ ] `[S]` A family of three gets 0, 2nd and 3rd rates in the order the policy row states; tuition only.
- [ ] `[S]` A payment covering 2.5 installments closes two and part-pays the third in one transaction.
- [ ] `[S]` Running the late-fee job twice on one day creates one fee per installment.
- [ ] `[S]` A withdrawal refund never exceeds the paid amount of refundable lines.

## Pitfalls

- **Sibling discount recalculated live from today's siblings** → past invoices change when a sibling leaves → stored discount lines.
- **Refund computed from the fee list** → refunds money that was never paid → paid amount per line.
- **Late fees without a unique key** → duplicate fees on job retries → unique per installment.

## Related

`domains/fintech/installments.md` · `domains/billing/refunds.md` · `backend/data/money.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/education/parent-portal.md` · `domains/education/enrollment.md`
