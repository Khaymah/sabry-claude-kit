# Refunds

- **Situation:** full or partial refund, several refunds on one payment, "استرداد", "رجّع الفلوس", refund after coupon or split.
- **Skip when:** the provider dashboard is the only place refunds happen and we never record them. Then mirror the provider's refund webhook as received.
- **Decision:** a refund is an append-only row validated against what was actually paid, inside the transaction that writes it, with the payment locked. Sum of refunds never exceeds the amount paid, and the limit is the discounted amount, not the list price. Ledger and allocation rules live in `backend/data/money.md`; this file adds only billing specifics.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Full refunds only, one payment per order |
| Standard | Partial refunds, several payments or invoices, a payment provider |
| Advanced | Marketplace splits, refunds to wallet, chargebacks, automated refund policies |

## Rules

### Minimum — always, never cut

- Refunds are rows (`Refunds`), never a mutated invoice or payment amount. Amounts are integer minor units. A refund points at the paid attempt (`Refunds.PaymentAttemptId` → `PaymentAttempts`, `Status = 'Paid'`, `domains/payments-egypt/gateway-checkout.md`); the payment rows are that table, not a second `Payments` design.
- Check and write in one transaction: lock the paid attempt (`SELECT … FOR UPDATE`), compute `Paid − SUM(earlier non-failed refunds)`, reject if the new amount is higher.
- The tenant filter applies when loading the payment; another tenant's payment is "not found".

### Standard — adds

- The limit is `Paid` (what the customer actually paid after coupons and credits), never the invoice subtotal or the plan price.
- Status codes (defaults; keep the project's): amount not a positive integer, or missing → `400 VALIDATION_FAILED`; amount above the remainder, attempt not `Paid`, or already fully refunded → 409 `REFUND_EXCEEDS_PAID`.
- Refund states are those of `domains/payments-egypt/gateway-refunds-voids.md` (`Requested`, `Submitted`, `Succeeded`, `Failed`, `NeedsReview`); every state but `Failed` counts against the limit. The provider call carries an idempotency key = refund id (`backend/reliability/idempotency.md`), and runs outside the lock.
- Refunding an invoice line allocates its share of the discount with the same allocation as the original (`backend/data/money.md`); the VAT share is refunded through a credit note (`domains/billing/vat-egypt.md`).
- Refund of a split invoice goes against the child that was paid; refund of a voided invoice is refused.
- Other flows (booking cancellation, returns) create refunds only through this locked path, keyed by payment, with their own record as `ReferenceType`/`ReferenceId`; a unique `(TenantId, PaymentAttemptId, ReferenceType, ReferenceId)` stops a repeat, and a later refund on the same payment is still allowed.
- `Refunds.BranchId` (nullable) is the branch the refunded sale belongs to, so per-branch sales and the till's Z report net it (`backend/reporting/dashboards-kpis.md`, `domains/retail/cashier-shift-z-report.md`).
- Audit entry: who, amount, reason (`backend/data/audit-log.md`); permission check per `backend/auth/rbac.md`.

### Advanced — adds

- Provider refund webhooks reconcile with our rows by provider id; a refund done in the provider dashboard creates a row marked `external`.
- A chargeback is its own record; refunds on a disputed payment are blocked.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice 1,000 EGP, 20% coupon, paid 800: refund request 900 | 409; the maximum is 800, shown in the error |
| Two refunds of 500 on a 800 payment at the same moment | Lock serialises them: the first passes, the second sees 300 left and gets 409 |
| Refund amount `0`, `-5`, `"10.5"`, `1e3` | 400 at the edge; never coerced |
| Provider call times out | Row stays `Submitted`, counts against the limit; a job asks the provider by idempotency key and settles it |
| Provider rejects the refund | Row `Failed`, limit released, the user sees the reason |
| Refund requested after a credit note already returned the VAT | The limit is computed from refund rows and credit notes together |
| Old payments with no stored paid amount | Backfilled from the provider before they can be refunded; refused until then |
| Data at 100×: a payment with thousands of partial refunds | Lock covers one payment row; sum uses index `(TenantId, PaymentAttemptId, Status)`; or a cached `RefundedMinor` updated in the same transaction |
| Staff of tenant A posts a refund on tenant B's payment id | `404 PAYMENT_NOT_FOUND`; nothing inserted, no provider call |
| Twice / parallel: refund button double-clicked | Same idempotency key returns the first refund; without a key, the lock makes the second 409 once the limit is used |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CreateRefund(Tx: TTx, TenantId: string, PaymentId: string, AmountMinor: bigint, Reference?: { Type: string; Id: string }, BranchId?: string) {
  if (AmountMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "too_small" }])
  const [Payment] = await Tx.select({ AmountMinor: PaymentAttempts.AmountMinor, Currency: PaymentAttempts.Currency, Status: PaymentAttempts.Status }).from(PaymentAttempts)
    .where(and(eq(PaymentAttempts.Id, PaymentId), eq(PaymentAttempts.TenantId, TenantId))).for("update")
  if (!Payment) throw new AppError("PAYMENT_NOT_FOUND", 404)
  if (Payment.Status !== "Paid") throw new AppError("REFUND_EXCEEDS_PAID", 409)
  const [Used] = await Tx.select({ Sum: sql`coalesce(sum(${Refunds.AmountMinor}), 0)::bigint`.mapWith(BigInt) }).from(Refunds)
    .where(and(eq(Refunds.TenantId, TenantId), eq(Refunds.PaymentAttemptId, PaymentId), ne(Refunds.Status, "Failed")))
  if (AmountMinor > Payment.AmountMinor - Used.Sum) throw new AppError("REFUND_EXCEEDS_PAID", 409)
  const [Created] = await Tx.insert(Refunds).values({ TenantId, PaymentAttemptId: PaymentId, BranchId, AmountMinor, Currency: Payment.Currency, Status: "Requested", ReferenceType: Reference?.Type, ReferenceId: Reference?.Id }).returning()
  return Created
}

export async function RefundPayment(Db: TDb, TenantId: string, PaymentId: string, AmountMinor: bigint) {
  const Refund = await Db.transaction((Tx) => CreateRefund(Tx, TenantId, PaymentId, AmountMinor))
  await SendRefundToProvider(Refund)
  return Refund
}
```

`CreateRefund` always runs inside the caller's transaction and never calls the provider, so other flows (cancellation, return, dispute) reserve the refund in their own transaction. `SendRefundToProvider` runs after commit with the refund id as idempotency key, then moves the row along the states of `domains/payments-egypt/gateway-refunds-voids.md`; a job sends `Requested` rows the request did not. `PaymentId` is the `PaymentAttempts.Id` the callers store as `Order.PaymentId`.

## Verify

- [ ] `[M]` Refund above paid is rejected; refund of another tenant's payment is 404.
- [ ] `[S]` 10 parallel refunds of 100 on a payment of 500: exactly 5 succeed.
- [ ] `[S]` With a 20% coupon the maximum equals the amount paid, not the list price.
- [ ] `[S]` `0`, negative and decimal amounts give 400; over-limit gives 409.
- [ ] `[S]` Killing the process after the insert leaves a `Requested` row that a job settles.

## Pitfalls

- **Limit read before the lock** → two refunds pass → lock first, then sum, in one transaction.
- **Limit from list price** → refunds more than the customer paid → use the paid amount.
- **Provider call inside the transaction** → long lock held on network time → insert `Requested`, commit, then call.
- **Failed refunds counted as used** → customer can never retry → exclude `Failed`.

## Related

`backend/data/money.md` · `backend/data/concurrency.md` · `backend/reliability/idempotency.md` · `domains/billing/vat-egypt.md` · `domains/billing/coupons.md`
