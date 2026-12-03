# Merchant settlement

- **Situation:** we accept payments on behalf of merchants (wallet pay, QR, cards through our acquiring partner) and settle to them: merchant discount rate (MDR, "عمولة التاجر"), VAT on our fee, T+1 or T+2 settlement, rolling reserve, refunds and chargebacks deducted, negative settlement days, settlement report per merchant, "التسوية ناقصة", "اتخصمت العمولة مرتين".
- **Skip when:** the gateway settles directly to the merchant (`domains/payments-egypt/split-payments-gateway.md`); marketplace vendors paid after delivery (`domains/marketplace/vendor-payouts.md`). Sending the money out is `domains/fintech/payouts.md`; matching the acquirer's file is `domains/fintech/reconciliation.md`.
- **Decision:** the fee for each payment is computed once at capture from the merchant's pricing row and stored on it (gross, fee, VAT on fee, net); a settlement batch per merchant, currency and cycle claims each unsettled payment, refund and chargeback exactly once, sums their stored values, applies the rolling reserve and carried-forward negatives, and posts one balanced journal moving the net from `MerchantPending` to the payable balance. MDR, reserve percentage and days, settlement lag and VAT treatment of fees are per-merchant configuration from the merchant agreement, with VAT and any regulator caps as dated rows confirmed by the accountant and compliance officer; names and codes the project uses win, while once-only claiming, stored per-payment fees and balanced journals stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few merchants, one fee rate, manual weekly settlement from a report |
| Standard | Per-merchant pricing, daily batches, refunds and chargebacks netted, reserve, statements |
| Advanced | Many acquirers and currencies, risk-based reserves, merchant groups, fee invoices to the tax authority |

## Rules

### Minimum — always, never cut

- At capture store on the payment: `GrossMinor`, `FeeMinor = HalfUp(Gross × MdrBps, 10,000) + MdrFixedMinor` clamped by the agreement's min/max, `VatMinor` on the fee when the dated tax row says so, `NetMinor = Gross − Fee − Vat`, `PricingId`. Later batches never recompute from today's pricing.
- Capture journal: Dr `GatewayClearing` (or the paying customer's wallet) gross; Cr `MerchantPending` net; Cr `FeeRevenue` fee; Cr `VatPayable` VAT (`domains/fintech/wallet-double-entry.md`, kinds added to its list).
- `SettlementBatches (TenantId, MerchantId, Currency, CycleKey, GrossMinor, RefundsMinor, ChargebacksMinor, FeesMinor, VatMinor, ReserveHeldMinor, ReserveReleasedMinor, CarriedMinor, NetMinor, Status)` unique `(TenantId, MerchantId, Currency, CycleKey)` with a `CHECK` that `NetMinor` equals the signed sum of the parts.
- Each source row (payment, refund, chargeback, reserve release) has a nullable `BatchId`; a batch claims rows with one `UPDATE … SET "BatchId" = $b WHERE "BatchId" IS NULL AND "MerchantId" = $m AND "TenantId" = $t AND "BusinessDate" <= $cutoff RETURNING`, so a row is settled once even if two batch runs race.
- Refunds deduct the refunded share of the stored net; whether the MDR fee is returned on a refund is a field of the agreement (default: not returned), stated on the statement.
- A negative batch (refunds and chargebacks above sales) pays nothing; its amount is carried into the next batch as `CarriedMinor`, never pulled from the merchant's bank automatically.
- Merchant users see only their merchant's batches and payments; another merchant's or tenant's batch id is `404 SETTLEMENT_NOT_FOUND`.

### Standard — adds

- `CycleKey` is the settlement date computed from the payments' business date (`domains/fintech/end-of-day-cutoffs.md`) plus the merchant's lag in banking days (`backend/data/working-days-holidays-calendar.md`).
- Rolling reserve: `ReserveHeld = Gross × ReserveBps / 10,000` floored (the remainder stays with the merchant), journal Dr `MerchantPending` Cr `MerchantReserve`; each held amount gets a `ReleaseDate`, and the batch on or after that date releases it (Dr `MerchantReserve` Cr the payable).
- Batch journal: Dr `MerchantPending` the net of claimed items, Cr `MerchantWallet` (payable) the batch net, with reserve and carried lines; the payout then follows `domains/fintech/payouts.md` from `MerchantWallet`.
- A batch is `Draft` while claiming, `Final` when its journal posts; a `Final` batch is never edited. A later correction is an `Adjustment` source row picked up by the next batch.
- Statement per batch lists every item with its stored fee and VAT; the monthly fee invoice to the merchant (e-invoice, `domains/accounting/e-invoice-egypt.md`) sums the stored fees, so statement and invoice agree to the piaster.
- Merchants owned by the same identity or commercial register number form a group; risk tiers, reserves and volume caps are evaluated per group.

### Advanced — adds

- Reserve percentage per merchant risk tier (chargeback ratio, refund ratio, age), changed by a dated pricing row, never retroactively.
- Several acquirers: each payment carries its acquirer; batches are per merchant regardless, while acquirer settlement files are reconciled separately against `GatewayClearing`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Payment 1,000.00, MDR 2.5% + 1.00, VAT on fee 14% (dated row, example value) | Fee 26.00, VAT 3.64, net 970.36, stored at capture |
| Payment 0.10 with MDR 2.5% and no minimum, or 1.00 with a 2.00 minimum fee | First: fee 0.25 piasters rounds to 0, and the agreement's minimum fee is the only fix, decided by the owner. Second: fee plus VAT would eat the payment, so `400 VALIDATION_FAILED` on `Amount` (`below_minimum`) |
| MDR changes on the 15th | Payments captured from the 15th use the new pricing; older ones keep their stored fee even if settled after |
| Day with 5,000.00 sales and 7,000.00 refunds | Batch net −2,000.00, nothing paid, carried into the next batch |
| Reserve 10% of 3,333.33 | 333.33 held (floored), released on the reserve date by the batch of that day |
| Chargeback arrives after the payment was settled | A chargeback source row deducted in the next batch; the old batch stays as it was |
| Attacker takes over a merchant account and changes the bank details before a large batch | Payout uses verified details older than the cooling period (`domains/fintech/payouts.md`); change alerts the old contact |
| Merchant runs many small sales to dodge a fixed fee by rounding, or splits volume across several merchant ids to stay in a low-risk tier | Per-payment minimum fee from the agreement; tiers and reserves per merchant group by identity or commercial register |
| Replayed capture webhook or a refund submitted twice | `ProcessedWebhooks` and refund idempotency: one payment row, one refund row, each settled once |
| Merchant user requests another merchant's statement id | `404 SETTLEMENT_NOT_FOUND` |
| Data at 100×: 50,000 merchants, 4M payments a day | Batch claims by merchant through a partial index `(TenantId, MerchantId, BusinessDate) WHERE "BatchId" IS NULL`; merchants processed in pages of 500, one short transaction each; sums computed in the same statement over the claimed rows (`WITH … UPDATE … RETURNING` then `SUM`), never a second scan |
| Twice / parallel: the batch job started twice, or for one merchant on two workers | Unique `(TenantId, MerchantId, Currency, CycleKey)` plus the `BatchId IS NULL` claim: the second run finds nothing to claim and returns the existing batch |

## Example — Standard, Bun + Hono + Drizzle

```ts
const HalfUp = (N: bigint, D: bigint) => (2n * N + D) / (2n * D)

export function PriceCapture(Gross: bigint, P: { MdrBps: bigint; FixedMinor: bigint; MinMinor: bigint; MaxMinor: bigint | null; VatBps: bigint }) {
  if (Gross <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  let Fee = HalfUp(Gross * P.MdrBps, 10_000n) + P.FixedMinor
  if (Fee < P.MinMinor) Fee = P.MinMinor
  if (P.MaxMinor !== null && Fee > P.MaxMinor) Fee = P.MaxMinor
  const Vat = HalfUp(Fee * P.VatBps, 10_000n)
  if (Fee + Vat >= Gross) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "below_minimum" }])
  return { FeeMinor: Fee, VatMinor: Vat, NetMinor: Gross - Fee - Vat }
}

export async function ClaimForBatch(Tx: TTx, TenantId: string, MerchantId: string, Currency: string, BatchId: string, CutoffDate: string) {
  const [Row] = await Tx.execute<{ Count: number; GrossMinor: string; FeesMinor: string; VatMinor: string; NetMinor: string }>(sql`
    WITH "Claimed" AS (
      UPDATE "MerchantPayments" SET "BatchId" = ${BatchId}
      WHERE "TenantId" = ${TenantId} AND "MerchantId" = ${MerchantId} AND "Currency" = ${Currency} AND "BatchId" IS NULL AND "BusinessDate" <= ${CutoffDate}::date
      RETURNING "GrossMinor", "FeeMinor", "VatMinor", "NetMinor")
    SELECT count(*)::int AS "Count", COALESCE(SUM("GrossMinor"), 0)::text AS "GrossMinor", COALESCE(SUM("FeeMinor"), 0)::text AS "FeesMinor",
           COALESCE(SUM("VatMinor"), 0)::text AS "VatMinor", COALESCE(SUM("NetMinor"), 0)::text AS "NetMinor"
    FROM "Claimed"`)
  return { Count: Row.Count, GrossMinor: BigInt(Row.GrossMinor), FeesMinor: BigInt(Row.FeesMinor), VatMinor: BigInt(Row.VatMinor), NetMinor: BigInt(Row.NetMinor) }
}
```

The batch transaction inserts the `Draft` batch (`onConflictDoNothing` on the cycle key; no row back means it exists), claims payments, refunds, chargebacks and due reserve releases the same way, computes the reserve and carry, writes the totals and posts one journal, then flips to `Final`. `PriceCapture` was run for the edge rows above (1,000.00 → 26.00 / 3.64 / 970.36). The claim and its sums are one statement, so a merchant with 500,000 rows in a cycle never ships them to the app; sums come back as text and become `bigint`. Ran on PostgreSQL 16: two parallel claims for one merchant and cutoff, one took all 50,000 rows and the other got zero.

Other stacks: claim by a conditional update on a nullable batch id, sum what was claimed, one journal per batch.

## Verify

- [ ] `[M]` Two batch runs in parallel for one merchant settle every payment exactly once.
- [ ] `[M]` Changing a merchant's MDR does not change the fee of any captured payment.
- [ ] `[M]` Every batch's `NetMinor` equals the sum of its parts and its journal sums to zero.
- [ ] `[S]` A negative day pays nothing and reduces the next batch by the carried amount.
- [ ] `[S]` Reserve held on day D is released by the batch on its release date, once.
- [ ] `[A]` Two merchant ids of one owner share one risk tier and reserve rate.

## Pitfalls

- **Computing fees on the batch total** → statement and per-payment fees differ by rounding → fee per payment at capture, batch sums.
- **Recomputing old fees from current pricing** → a price change rewrites history → stored per payment.
- **Settling by date range without a claim** → a late-committed payment falls between two batches or into both → `BatchId IS NULL` claim.
- **Debiting the merchant's bank for a negative day** → disputes and failed debits → carry forward.

## Related

`domains/fintech/payouts.md` · `domains/fintech/reconciliation.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/chargebacks.md` · `domains/fintech/fee-pricing-engine.md` · `domains/fintech/end-of-day-cutoffs.md` · `domains/billing/vat-egypt.md` · `domains/accounting/e-invoice-egypt.md`
