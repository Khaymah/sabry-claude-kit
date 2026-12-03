# Gateway split payments for marketplaces

- **Situation:** the payment provider splits one customer payment between the platform and vendors at source (vendor sub-accounts or sub-merchants, split rules sent with the payment), "الفلوس تنزل للتاجر على طول", refunds on a split payment, the platform's commission kept at source.
- **Skip when:** the platform collects everything and pays vendors later (`domains/marketplace/vendor-payouts.md`, `domains/fintech/payouts.md`). The order split per vendor and the commission rules themselves are `domains/marketplace/multi-vendor-orders.md` and `domains/marketplace/commissions.md`.
- **Decision:** the split is computed by us at intention time from the stored vendor-order allocations and commissions, saved as `PaymentSplits` rows that sum exactly to the attempt amount, and sent with the payment; after payment the vendor ledger records what the provider reports it settled to each sub-account, compared with our rows, and refunds are capped per vendor order by its split. Which providers support splits, the split count limit, who bears fees and refunds, and how sub-merchants are onboarded come from the owner's contract and the provider's current docs; names and codes the project uses win, while server-computed splits, exact sums and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Few vendors, provider split on capture, refunds handled by staff |
| Standard | Many vendors, partial cancellations and refunds per vendor, settlement matching per sub-account |
| Advanced | Delayed splits released on delivery, several providers, vendors in both settlement modes |

## Rules

### Minimum — always, never cut

- `VendorProviderAccounts (TenantId, VendorId, Provider, SubMerchantId, Status)` unique `(TenantId, VendorId, Provider)`; only `Active` accounts (verified by the provider and approved in `domains/marketplace/vendor-onboarding.md`) receive splits.
- A cart with a vendor that has no active sub-account fails before any provider call with `409 VENDOR_NOT_PAYABLE` (default code), unless the owner chose platform collection for such vendors.
- Splits come from stored rows only: each vendor order's total minus its commission goes to the vendor; the platform gets the rest, including every rounding remainder. Integer minor units (`backend/data/money.md`).
- `PaymentSplits (TenantId, PaymentAttemptId, VendorOrderId, Recipient, SubMerchantId, AmountMinor)` unique `(TenantId, PaymentAttemptId, VendorOrderId) NULLS NOT DISTINCT` (the platform row has no vendor order), so building twice for one attempt fails instead of doubling; the insert function asserts `SUM = attempt amount` and a test pins it.
- Vendor ids, sub-merchant ids and amounts in the request body are ignored.
- The callback is verified and applied like any checkout (`gateway-checkout.md`); then the provider's reported split is compared to ours. A difference does not unpay the order: it sets `SplitMismatch`, alerts finance, and the vendor ledger records the provider's figure.
- Each vendor order stores `SettlementMode` (`ProviderSplit` or `Platform`); payout runs skip `ProviderSplit` money so a vendor is never paid twice.

### Standard — adds

- Refund per vendor order: cap = its split amount plus the platform share allocated to it, minus earlier refunds, checked with the attempt locked; above it is `409 REFUND_EXCEEDS_SPLIT`. The adapter sends the provider's split-refund shape (from the vendor sub-account, the platform, or both, per contract).
- Partial cancellation of one vendor's part after payment is a refund of that vendor order only.
- Gateway fee bearer per contract: platform, or pro-rata per split; recorded as fee entries per split, never hidden in the vendor amount.
- Commission is earned when the split settles; refunds reverse it in proportion (`domains/marketplace/commissions.md`).
- Settlement reports are matched per sub-account and per attempt (`domains/fintech/reconciliation.md`).
- A sub-account suspended by the provider after checkout: the provider may hold funds; the vendor order is flagged and shipping waits for the owner's rule.

### Advanced — adds

- Delayed splits (funds held by the provider until we release on delivery) where the provider supports them; release is an idempotent call per vendor order.
- Vendors move between settlement modes only from a cut-off date, never for open orders.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Three vendors, 1,000.00 total with an order discount | Splits come from the stored per-vendor allocations; commission rounding remainders go to the platform; the sum is exactly 1,000.00 |
| Cart includes a vendor without an active sub-account | `409 VENDOR_NOT_PAYABLE` before the intention, or platform collection if the owner chose it |
| Provider reports vendor A got 300.00, we expected 310.00 | Order paid (total matches); `SplitMismatch`; vendor ledger shows 300.00; finance alerted |
| Refund of 200.00 on a vendor order whose cap is 150.00 | `409 REFUND_EXCEEDS_SPLIT`; no provider call |
| Refund after the provider settled and the vendor sub-account is empty | Provider rejects or debits the platform per contract; the refund row goes `NeedsReview` |
| Request body carries `SubMerchantId` or vendor amounts | Ignored; splits come from our rows |
| Tenant A's vendor sub-account referenced in tenant B's order | Lookup by `TenantId` finds nothing: `409 VENDOR_NOT_PAYABLE`; nothing crosses tenants |
| Commission rule edited between intention and callback | The stored splits apply; the callback compares with them |
| A vendor order whose commission exceeds its total (bad data or a 100% promo) | `SPLIT_INVALID` before any provider call; a negative split is never sent |
| Data at 100×: a cart with 40 vendors | Above the provider's split limit (config): `409 TOO_MANY_SPLITS` or platform collection; three queries whatever the vendor count (vendor orders on index `(TenantId, OrderId)`, accounts with one `inArray`, one multi-row insert) |
| Twice / parallel: the paid callback arrives twice | Same conditional transition; vendor ledger entries unique per `(PaymentSplitId, Kind)`: one credit per vendor |
| Orders paid before splits were enabled | `SettlementMode = 'Platform'`; they stay in the payout flow |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function BuildSplits(Tx: TTx, TenantId: string, AttemptId: string, Provider: string, MaxSplits: number) {
  const [Attempt] = await Tx.select().from(PaymentAttempts)
    .where(and(eq(PaymentAttempts.Id, AttemptId), eq(PaymentAttempts.TenantId, TenantId))).for("update")
  if (!Attempt) throw new AppError("ATTEMPT_NOT_FOUND", 404)
  const Parts = await Tx.select({ VendorOrderId: VendorOrders.Id, VendorId: VendorOrders.VendorId, TotalMinor: VendorOrders.TotalMinor, CommissionMinor: VendorOrders.CommissionMinor })
    .from(VendorOrders).where(and(eq(VendorOrders.TenantId, TenantId), eq(VendorOrders.OrderId, Attempt.OrderId))).orderBy(VendorOrders.Id)
  if (!Parts.length) throw new AppError("ORDER_EMPTY", 409)
  if (Parts.length + 1 > MaxSplits) throw new AppError("TOO_MANY_SPLITS", 409)
  const Accounts = await Tx.select().from(VendorProviderAccounts)
    .where(and(eq(VendorProviderAccounts.TenantId, TenantId), eq(VendorProviderAccounts.Provider, Provider), eq(VendorProviderAccounts.Status, "Active"), inArray(VendorProviderAccounts.VendorId, Parts.map((P) => P.VendorId))))
  const SubOf = new Map(Accounts.map((A) => [A.VendorId, A.SubMerchantId]))
  const Missing = Parts.filter((P) => !SubOf.has(P.VendorId)).map((P) => P.VendorId)
  if (Missing.length) throw new AppError("VENDOR_NOT_PAYABLE", 409, { VendorIds: Missing })
  const Rows = Parts.map((P) => ({ TenantId, PaymentAttemptId: AttemptId, VendorOrderId: P.VendorOrderId, Recipient: "Vendor", SubMerchantId: SubOf.get(P.VendorId)!, AmountMinor: P.TotalMinor - P.CommissionMinor }))
  const VendorsTotal = Rows.reduce((S, R) => S + R.AmountMinor, 0n)
  if (Rows.some((R) => R.AmountMinor < 0n) || VendorsTotal > Attempt.AmountMinor) throw new AppError("SPLIT_INVALID", 500)
  const All = [...Rows, { TenantId, PaymentAttemptId: AttemptId, VendorOrderId: null, Recipient: "Platform", SubMerchantId: null, AmountMinor: Attempt.AmountMinor - VendorsTotal }]
  await Tx.insert(PaymentSplits).values(All)
  return All
}
```

The empty-order guard runs before `inArray`, so it never receives an empty list. The platform row takes the remainder, so the sum equals the attempt amount by construction; the provider intention is created after commit from these rows.

## Verify

- [ ] `[M]` For random carts, `SUM(PaymentSplits.AmountMinor)` equals the attempt amount.
- [ ] `[M]` A tampered request with vendor amounts produces the same splits as an untampered one.
- [ ] `[S]` A refund above a vendor order's cap returns `409 REFUND_EXCEEDS_SPLIT`.
- [ ] `[S]` A payout run never includes money from `ProviderSplit` vendor orders.
- [ ] `[A]` Releasing a delayed split twice calls the provider once.

## Pitfalls

- **Recomputing splits from today's commission rules at callback** → numbers drift from what was sent → stored rows.
- **Paying split vendors again in the payout run** → double payment → `SettlementMode`.
- **Rounding each vendor's share independently** → the sum misses by a piaster and the provider rejects → remainder to the platform.

## Related

`domains/marketplace/multi-vendor-orders.md` · `domains/marketplace/commissions.md` · `domains/marketplace/vendor-payouts.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/fintech/reconciliation.md`
