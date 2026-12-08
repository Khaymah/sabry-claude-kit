# Visit billing

- **Situation:** the bill for a clinic visit (فاتورة الكشف), consultation plus procedures, lab or X-ray on the same visit, follow-up visit free within days (اعادة/استشارة), session packages (باقة 10 جلسات علاج طبيعي), doctor or admin discounts, the patient pays part now, the visit is cancelled after paying.
- **Skip when:** the clinic charges one fixed fee collected outside the system; or an insurer pays everything (then `domains/healthcare/insurance-claims.md`).
- **Decision:** each visit has one invoice whose lines snapshot the service price at the time of the service; payments, package consumptions, discounts and refunds are separate rows, and the invoice status is derived from their sums inside the transaction that writes them. Money follows `backend/data/money.md` (integer piasters); refunds follow `domains/billing/refunds.md`. Prices, discount limits, follow-up window and statuses the owner stated or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Consultation fee only, paid in full at reception |
| Standard | Several services per visit, partial payments, discounts with limits, cancellations and refunds |
| Advanced | Prepaid packages, follow-up rules, insurance share, doctor commission reports |

## Rules

### Minimum — always, never cut

- Amounts are `bigint` piasters with `Currency` (`backend/data/money.md`); every query filters by `TenantId` and branch scope.
- Each line stores `ServiceId`, snapshot `ServiceName`, `UnitPriceMinor`, `Quantity`, `DiscountMinor`, `TotalMinor`; changing the price list never changes existing invoices.
- Paying and refunding are rows, never edits of an amount. `PaidMinor` cached on the invoice changes only in the same transaction as the payment row, by relative update.
- Overpayment is refused: a payment above `PatientDueMinor - PaidMinor` is `409 OVERPAYMENT` unless the owner wants credit balances. `PatientDueMinor` equals `TotalMinor` for self-pay and the sum of the lines' `PatientShareMinor` with insurance (`domains/healthcare/insurance-claims.md`).
- Edge bounds: amounts are integers 1 to 10^11 piasters sent as strings, `Method` from the enum, `Quantity` 1–100, discount reason ≤ 200 chars; an invoice id outside the caller's tenant or branch scope → 404.

### Standard — adds

- Invoice status derived from sums: `Open` (nothing paid), `PartiallyPaid`, `Paid`, `Void`. Set in the same transaction as the payment, under `SELECT … FOR UPDATE` of the invoice.
- Lines can be added while the visit is open (the doctor adds an X-ray); after the visit is `Completed` and the invoice `Paid`, changes are a credit note or an extra invoice, never an edit.
- Discounts: per-line or invoice-level, as basis points or a fixed amount, with a reason. Each role has a maximum the owner sets (example policy: `Reception` 0, `Doctor` 2,000 bps, `Admin` unlimited); above it → 403 `DISCOUNT_LIMIT`. The approver is stored on the discount.
- Cancelling a visit before any service is rendered voids the invoice if nothing is paid; if paid, it creates a refund through `domains/billing/refunds.md` (limit = what was paid, not the list price) and then voids.
- Cancelling after some services were rendered refunds only the unrendered lines; rendered lines stay billed.
- VAT: whether a medical service is taxable, exempt or zero-rated is the owner's accountant's decision, not this file's; the rate (`VatRateBps`, `0` with an `ExemptionReason` when exempt) is a field on each service with an effective date, copied to the line, never assumed (`domains/billing/vat-egypt.md`).

### Advanced — adds

- Packages: buying a package creates `PackageBalances(PatientId, PackageId, SessionsLeft, ExpiresOn)`; each visit consumes one session by `UPDATE … SET "SessionsLeft" = "SessionsLeft" - 1 WHERE "SessionsLeft" > 0 AND "ExpiresOn" >= $today RETURNING`, writing a `PackageConsumptions` row linked to the visit line (price 0 on the line, package id kept).
- Cancelling a visit paid by a package returns the session with a relative increment and a reversal row, in the same transaction as the cancel.
- Refund of an unused package is pro-rata on the price actually paid, minus consumed sessions at the per-session price the owner set.
- Follow-up visits: a `FollowUpDays` per service; a visit for the same patient, doctor and service within the window from the last paid consultation gets the follow-up price, decided by the server, shown with the original visit date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Consultation 400.00 EGP, patient pays 150.00 now | Payment row 15000; invoice `PartiallyPaid`, remaining 25000 shown at the next visit |
| Payment 300.00 when 250.00 remains | 409 `OVERPAYMENT` with the remaining amount |
| Doctor gives 30% when his limit is 20% | 403 `DISCOUNT_LIMIT`; an admin can apply it, stored with the admin as approver |
| Price list changed today, visit opened yesterday and still open | Existing lines keep their price; lines added today use today's price |
| Visit cancelled after the patient paid 400 and no service was rendered | Refund row of 400 (method per `domains/payments-egypt/`), invoice `Void`, appointment `Cancelled`, in one transaction for the status, the refund call through a job |
| Cancelled after consultation rendered but before the X-ray | Only the X-ray line is refunded; the consultation stays billed |
| Package session used on the day the package expires | Allowed (expiry is a `date` compared with today in `Africa/Cairo`); the next day → 409 `PACKAGE_EXPIRED` |
| Follow-up visit on day 15 with a 14-day window | Full price; the boundary is tested |
| Invoices from before line snapshots existed | Read-only; their total stays as stored; never recomputed from the current price list |
| Receptionist of branch A posts a payment to an invoice id of branch B or another tenant | 404 `NOT_FOUND`; the locked lookup filters `TenantId` and `BranchId IN (scope)` |
| Data at 100×: 5M payments a month, daily revenue report across 50 branches | One `GROUP BY` over payments on index `(TenantId, BranchId, PaidAt)` with Cairo-day bounds converted to UTC; no per-invoice loop; closed months read from a daily summary table |
| Twice / parallel: reception and the doctor's assistant record the last payment at once | Invoice row locked; the first makes it `Paid`, the second gets 409 `OVERPAYMENT` |
| Twice / parallel: last package session consumed by two visits at once | Conditional decrement lets one pass; the other gets 409 `PACKAGE_EMPTY` and is billed normally |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordPayment(Ctx: TCtx, InvoiceId: string, AmountMinor: bigint, Method: TMethod) {
  if (AmountMinor <= 0n || AmountMinor > 100_000_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "invalid_value" }])
  return db.transaction(async (Tx) => {
    const [Inv] = await Tx.select().from(Invoices)
      .where(and(eq(Invoices.TenantId, Ctx.TenantId), inArray(Invoices.BranchId, Ctx.BranchIds), eq(Invoices.Id, InvoiceId)))
      .for("update")
    if (!Inv) throw new AppError("NOT_FOUND", 404)
    if (Inv.Status === "Void") throw new AppError("INVOICE_VOID", 409)
    const Remaining = Inv.PatientDueMinor - Inv.PaidMinor
    if (AmountMinor > Remaining) throw new AppError("OVERPAYMENT", 409, { RemainingMinor: String(Remaining) })
    await Tx.insert(Payments).values({ TenantId: Ctx.TenantId, InvoiceId, AmountMinor, Currency: Inv.Currency, Method, ReceivedBy: Ctx.UserId })
    const Paid = Inv.PaidMinor + AmountMinor
    const [Row] = await Tx.update(Invoices)
      .set({ PaidMinor: sql`${Invoices.PaidMinor} + ${AmountMinor}`, Status: Paid === Inv.PatientDueMinor ? "Paid" : "PartiallyPaid" })
      .where(and(eq(Invoices.TenantId, Ctx.TenantId), eq(Invoices.Id, InvoiceId))).returning()
    return Row
  })
}
```

Cash payments at reception take an `Idempotency-Key` from the form, so a double submit records one payment (`backend/reliability/idempotency.md`).

Other stacks: same lock, check and two writes in one transaction.

## Verify

- [ ] `[M]` Changing a service price leaves every existing invoice total unchanged.
- [ ] `[S]` Ten parallel payments of 100 on an invoice with 300 remaining → three succeed, seven 409, `PaidMinor = TotalMinor`.
- [ ] `[S]` A doctor's discount above the role limit returns 403.
- [ ] `[S]` Cancelling a paid visit creates one refund row and voids the invoice.
- [ ] `[A]` Two parallel visits on a package with one session left → one consumption, `SessionsLeft = 0`.

## Pitfalls

- **Status computed in the UI** → an invoice shows `Paid` with money missing → derive from payment rows in the transaction.
- **Refund up to the list price** → refunds more than the discounted amount paid → limit is the paid sum.
- **Package sessions as a counter without consumption rows** → no way to reverse a cancelled visit → consumption and reversal rows.
- **Assuming 14% VAT on medical services** → wrong invoices → rate per service from the accountant.

## Related

`backend/data/money.md` · `domains/billing/refunds.md` · `domains/billing/coupons.md` · `domains/billing/vat-egypt.md` · `domains/healthcare/insurance-claims.md` · `domains/healthcare/clinic-appointments.md` · `backend/reliability/idempotency.md`
