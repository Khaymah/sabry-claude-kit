# Multi-vendor orders

- **Situation:** a marketplace where one cart holds products from several vendors, one payment for the whole cart, a sub-order per vendor that each vendor ships on its own, a vendor cancels its part, partial cancellation and refunds, shipping fee per vendor, "the vendor sees other vendors' items".
- **Skip when:** one seller only (`domains/commerce/cart-checkout.md`, `domains/commerce/order-state-machine.md`); or each vendor checks out separately with its own payment.
- **Decision:** one `Orders` row holds the customer and the single payment; each vendor gets a `VendorOrders` row with its own lines, totals, status machine and shipments; every amount (discount, shipping, refund, commission) is allocated to a vendor order at checkout and stored, so cancelling or refunding one vendor's part never recomputes another's.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Few vendors, one payment, sub-orders per vendor, whole sub-order cancel |
| Standard | Line-level cancellation, platform coupons split across vendors, per-vendor shipping, vendor-scoped access |
| Advanced | Split payments at the provider, vendor-funded vs platform-funded discounts, cross-vendor bundles |

## Rules

### Minimum — always, never cut

- Money per `backend/data/money.md`: each `VendorOrders` row stores `SubtotalMinor`, `DiscountMinor`, `ShippingMinor`, `TaxMinor`, `TotalMinor`; the sum over vendor orders equals the order total, enforced by a check in the checkout transaction and a test.
- A vendor user sees and acts only on `VendorOrders` where `VendorId` is theirs; every vendor endpoint filters by tenant and `VendorId` from the session, never from the URL (`backend/auth/rbac.md`). Customer data shown to a vendor is limited to what shipping needs.
- Each vendor order has its own status machine (`domains/commerce/order-state-machine.md`); the parent order status is derived (all cancelled → `Cancelled`; every part not cancelled is `Delivered` → `Delivered`; otherwise `InProgress`), never set by hand.
- Stock is reserved per vendor's product in the checkout transaction (`domains/inventory/reservations.md`); one vendor out of stock fails the checkout for that line, not silently.

### Standard — adds

- Platform coupon on the cart: allocated to vendor orders proportionally to their subtotals with the remainder on the last (`Allocate` in `backend/data/money.md`), then to lines inside each vendor order. Stored, never recomputed. It lowers what the customer pays, not the vendor's earnings or commission base: platform-funded unless flagged otherwise (`domains/marketplace/commissions.md`).
- Shipping is per vendor order (each ships separately), priced at checkout (`domains/commerce/shipping.md` or `domains/logistics/zones-pricing.md`); free-shipping thresholds apply per vendor unless the owner says per cart.
- Partial cancellation (a line or a whole vendor order) is a guarded update on that vendor order's status; the refund is that part's stored paid amount (`domains/commerce/returns.md` share rules) against the one payment, capped by what is still refundable.
- A vendor cancelling an accepted order is recorded with a reason and counts toward the vendor's cancellation rate.
- A vendor must accept within N hours (config); unaccepted vendor orders auto-cancel by a job and the customer is refunded that part only.
- Commission is computed per line at checkout and stored (`domains/marketplace/commissions.md`).
- Customer order view shows one order grouped by vendor with each part's status and tracking.

### Advanced — adds

- Split payments at the provider (where supported) carry the vendor order id per split; our stored allocation is the source and the provider's split is checked against it.
- Discounts flagged `FundedBy = Vendor | Platform`: a vendor-funded coupon reduces that vendor's earnings, a platform one does not.
- Bundles across vendors are sold as separate lines with an allocated bundle discount; they cannot be cancelled partially unless the bundle rule allows it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cart with 3 vendors, coupon 100.00 off, subtotals 300/200/100 | Allocated 50.00/33.33/16.67 (remainder on the last); stored per vendor order; sum is 100.00 exactly |
| Vendor B cancels its part after payment | Only B's vendor order is `Cancelled`; refund equals B's stored total; A and C continue; parent stays `InProgress` |
| Customer cancels one line in vendor A's part before shipping | A's line cancelled, A's totals reduced by the line's stored share; refund that share; commission on that line reversed |
| Vendor A's shipping fee after A is fully cancelled | Refunded with A's part; other vendors' shipping unchanged |
| Two vendors cancel at the same moment | Each guarded update touches its own vendor order; refunds lock the payment row so their sum never exceeds what was paid; the parent row lock in `RecomputeParentStatus` makes the second see the first's cancel, so the parent ends `Cancelled` when every part is |
| Vendor user calls `GET /vendor-orders/{id}` of another vendor | `404`, not `403`, so ids cannot be probed |
| Product deactivated by the vendor while it sits in carts | Checkout rejects that line with `409 PRODUCT_UNAVAILABLE` (default code; keep the project's); other lines unaffected until the customer confirms |
| One vendor's stock fails during checkout | The whole checkout transaction rolls back with the failing lines listed; no partial order is created unless the owner asked for it |
| Data at 100×: 10k vendors, 1M vendor orders per month | Vendor dashboards read by index `(TenantId, VendorId, Status, CreatedAt DESC, Id)` with keyset pages of 50 and only list columns; parent status derived on write, not on read |
| Twice / parallel: customer double-submits checkout | Idempotency on the cart id (`backend/reliability/idempotency.md`): one order, one set of vendor orders, one charge |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SplitCart(Lines: TCartLine[], CouponMinor: bigint) {
  const ByVendor = Map.groupBy(Lines, (L) => L.VendorId)
  const Vendors = [...ByVendor.keys()].sort()
  const Subtotals = Vendors.map((V) => ByVendor.get(V)!.reduce((S, L) => S + L.UnitPriceMinor * BigInt(L.Quantity), 0n))
  const Total = Subtotals.reduce((A, B) => A + B, 0n)
  const Discount = CouponMinor > Total ? Total : CouponMinor
  const Shares = Total === 0n ? Subtotals.map(() => 0n) : AllocateProportional(Discount, Subtotals)
  return Vendors.map((VendorId, I) => ({ VendorId, Lines: ByVendor.get(VendorId)!, SubtotalMinor: Subtotals[I], DiscountMinor: Shares[I] }))
}

export function AllocateProportional(Amount: bigint, Weights: bigint[]): bigint[] {
  const Sum = Weights.reduce((A, B) => A + B, 0n)
  const Parts = Weights.map((W) => (Amount * W) / Sum)
  Parts[Parts.length - 1] += Amount - Parts.reduce((A, B) => A + B, 0n)
  return Parts
}

export async function CancelVendorOrder(Tx: TTx, TenantId: string, VendorId: string, VendorOrderId: string, Reason: string) {
  if (Reason.length < 3 || Reason.length > 500) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Reason", Code: "out_of_range" }])
  const [Vo] = await Tx.update(VendorOrders).set({ Status: "Cancelled", CancelReason: Reason })
    .where(and(eq(VendorOrders.Id, VendorOrderId), eq(VendorOrders.TenantId, TenantId), eq(VendorOrders.VendorId, VendorId), inArray(VendorOrders.Status, ["Pending", "Accepted"])))
    .returning()
  if (!Vo) throw new AppError("VENDOR_ORDER_NOT_CANCELLABLE", 409)
  const [Order] = await Tx.select({ PaymentId: Orders.PaymentId }).from(Orders).where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, Vo.OrderId)))
  await CreateRefund(Tx, TenantId, Order.PaymentId, Vo.TotalMinor, { Type: "VendorOrder", Id: Vo.Id })
  await RecomputeParentStatus(Tx, TenantId, Vo.OrderId)
  return Vo
}
```

Vendors are sorted so the remainder lands on the same vendor every time. `RecomputeParentStatus` first locks the parent `Orders` row (`FOR UPDATE`, with `TenantId`) and only then reads the sibling vendor orders: without that lock, two vendors cancelling at once each see the other's part still open and the parent stays `InProgress` with every part cancelled. `CreateRefund(Tx, TenantId, PaymentId, AmountMinor, { Type, Id })` is the one function of `domains/billing/refunds.md`: it locks the payment, checks the refundable amount and inserts a `pending` refund; the provider call runs after commit, never inside this transaction.

Other stacks: the allocation and the per-vendor guarded update carry the idea.

## Verify

- [ ] `[M]` The sum of vendor order totals equals the order total for every checkout in the test suite.
- [ ] `[M]` A vendor token cannot read another vendor's order (404).
- [ ] `[S]` Cancelling one vendor's part refunds exactly its stored total; other parts unchanged.
- [ ] `[S]` Two parallel vendor cancellations never refund more than was paid.
- [ ] `[A]` A vendor-funded coupon lowers only that vendor's earnings.

## Pitfalls

- **One status on the parent order** → one vendor's delay blocks or misreports the others → status per vendor order.
- **Recomputing the discount split on cancel** → refund differs from what was charged → stored allocation.
- **Vendor id from the request path** → vendors read each other's orders → from the session.

## Related

`domains/commerce/cart-checkout.md` · `domains/commerce/order-state-machine.md` · `domains/marketplace/commissions.md` · `domains/marketplace/vendor-payouts.md` · `backend/data/money.md` · `backend/data/multi-tenancy.md` · `backend/auth/rbac.md` · `domains/billing/refunds.md`
