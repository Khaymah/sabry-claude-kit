# Marketplace disputes

- **Situation:** a buyer opens a dispute against a vendor (item not received, not as described, damaged, wrong item), both sides upload evidence, deadlines to respond, platform decides, refund full or partial, vendor payout held meanwhile, escalation, card chargebacks from the bank.
- **Skip when:** single-seller store: a complaint is a return (`domains/commerce/returns.md`) or a gateway refund (`domains/payments-egypt/gateway-refunds-voids.md`).
- **Decision:** a dispute is a guarded state machine on one vendor order (`Open → AwaitingVendor → AwaitingBuyer → UnderReview → Resolved`, plus `Withdrawn`), opening it places a payout hold for the disputed amount in the same transaction, every deadline is a stored timestamp acted on by a job, and the resolution writes the refund and the vendor ledger entries once, then releases the hold.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Buyer opens, staff decide, refund through the normal refund flow |
| Standard | Vendor response window, evidence uploads, payout holds, partial refunds, deadlines with auto-outcomes |
| Advanced | Chargeback intake from the gateway, escalation tiers, dispute rates feeding vendor penalties |

## Rules

### Minimum — always, never cut

- A dispute's subject is a vendor order or a service booking: nullable `VendorOrderId` and `BookingId` with `CHECK (num_nonnulls("VendorOrderId", "BookingId") = 1)` (`domains/marketplace/service-bookings-marketplace.md`). One open dispute per subject: partial unique indexes `(TenantId, VendorOrderId)` and `(TenantId, BookingId)`, each `WHERE "Status" NOT IN ('Resolved', 'Withdrawn')`.
- Only the buyer of that order opens it, within the dispute window (default 30 Cairo days after delivery or after the promised date for non-delivery); the vendor and staff see it through tenant and role filters (`backend/auth/rbac.md`).
- The disputed amount is validated: positive integer minor units, not more than what is still refundable on that vendor order (`backend/data/money.md`); a malformed or non-positive amount is `400`, more than refundable is `409 AMOUNT_EXCEEDS_REFUNDABLE` (default codes; keep the project's).
- Every query and UPDATE carries `TenantId`; a buyer sees only disputes on his orders, a vendor only those on his vendor orders (ids from the session); anyone else's dispute id → 404. Resolving needs a server-checked staff permission. Notes ≤ 2,000 chars, at most 10 evidence files of ≤ 10 MB each.
- Refunds from a dispute go through the same refund function as returns, with the payment row locked, so a return and a dispute on the same order cannot together refund more than was paid.

### Standard — adds

- Opening, in one transaction: dispute row, `PayoutHolds` row for the disputed amount (`domains/marketplace/vendor-payouts.md`), `RespondBy` = now + vendor window (default 3 days), outbox notification to the vendor.
- Transitions are guarded updates; who may move which step is fixed: vendor responds (`AwaitingVendor → AwaitingBuyer` or offers a refund), buyer accepts or escalates, staff resolve.
- Deadline job: vendor silent past `RespondBy` → escalate to `UnderReview` (or auto-resolve for the buyer if the owner chooses); buyer silent past their deadline → `Withdrawn` or resolved for the vendor, per owner rule. Each auto-step is stored with actor `system`.
- Evidence is uploads (`backend/files/uploads.md`) attached as `DisputeEvidence(DisputeId, PartyRole, FileId, Note)`; insert-only; visible to both parties and staff, except staff-only notes.
- Proof of delivery is attached automatically for "not received" claims (`domains/logistics/proof-of-delivery.md`).
- Resolution outcomes: `RefundFull`, `RefundPartial(AmountMinor)`, `ReturnAndRefund` (return flow first), `NoRefund`. On resolve: refund (if any), vendor ledger debit of the vendor's share with the commission share reversed (`domains/marketplace/commissions.md`), hold released, all in one transaction or through the outbox for the provider call.
- Messages between parties live on the dispute; phone numbers and links are masked to keep the conversation on-platform.

### Advanced — adds

- Chargebacks from the gateway webhook open or attach to a dispute with `Source = 'Chargeback'`; the platform's evidence deadline from the bank drives `RespondBy`.
- Escalation tiers: senior reviewer for amounts above a threshold; decisions above another threshold need two approvers.
- Vendor dispute rate (lost disputes ÷ orders, 90 days) feeds vendor penalties, holding period or suspension.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Buyer opens a second dispute on the same vendor order | `409 DISPUTE_ALREADY_OPEN` (default code; keep the project's) with the existing dispute id |
| Dispute for 900.00 on a vendor order where 300.00 was already refunded from 1,000.00 | `409 AMOUNT_EXCEEDS_REFUNDABLE`; maximum is 700.00 |
| Vendor already paid out, dispute resolved with full refund | Vendor ledger goes negative and is recovered from later earnings (`domains/marketplace/vendor-payouts.md`); the buyer is refunded at once by the platform |
| Vendor responds one minute after `RespondBy` | The deadline job already escalated; the late response is attached as evidence, the state is not rewound |
| Resolve clicked twice by staff | Guarded `WHERE "Status" = 'UnderReview'`; one refund, one ledger entry, one hold release |
| Buyer withdraws while staff are resolving | Whichever guarded update commits first wins; the other gets `409 DISPUTE_STATE_CHANGED` |
| Chargeback arrives for an order already refunded through a dispute | Linked to the dispute; evidence of the refund sent to the gateway; no second refund |
| Deadline falls on a Friday or Eid | Counted in calendar days by default; business days only if the owner set it, using the holiday table |
| Vendor B opens `/disputes/:id` of a dispute against vendor A | `404`; the lookup carries `TenantId` and the session's `VendorId` |
| Data at 100×: 100k open disputes | Deadline job reads partial index `(RespondBy) WHERE "Status" IN ('AwaitingVendor', 'AwaitingBuyer')` in pages of 500, each escalation its own guarded update; active holds summed per vendor on partial index `(TenantId, VendorId) WHERE "ReleasedAt" IS NULL` |
| Twice / parallel: buyer double-clicks "open dispute" | Partial unique index: one dispute, one hold; the second request returns the existing dispute |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ResolveDispute(Ctx: TCtx, DisputeId: string, Outcome: TOutcome) {
  RequirePermission(Ctx, "Disputes.Resolve")
  const { TenantId, UserId: StaffId } = Ctx
  return db.transaction(async (Tx) => {
    const [D] = await Tx.update(Disputes)
      .set({ Status: "Resolved", Outcome: Outcome.Kind, ResolvedBy: StaffId, ResolvedAt: sql`now()` })
      .where(and(eq(Disputes.Id, DisputeId), eq(Disputes.TenantId, TenantId), eq(Disputes.Status, "UnderReview")))
      .returning()
    if (!D) throw new AppError("DISPUTE_STATE_CHANGED", 409)
    const Amount = Outcome.Kind === "RefundFull" ? D.AmountMinor : Outcome.Kind === "RefundPartial" ? Outcome.AmountMinor : 0n
    if (Amount < 0n || Amount > D.AmountMinor) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "out_of_range" }])
    if (Amount > 0n) {
      const [Order] = await Tx.select({ PaymentId: Orders.PaymentId }).from(Orders).where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, D.OrderId)))
      const Refund = await CreateRefund(Tx, TenantId, Order.PaymentId, Amount, { Type: "Dispute", Id: D.Id })
      await DebitVendorForRefund(Tx, TenantId, D.VendorId, D.VendorOrderId, Refund)
    }
    await Tx.update(PayoutHolds).set({ ReleasedAt: sql`now()` })
      .where(and(eq(PayoutHolds.TenantId, TenantId), eq(PayoutHolds.ReferenceId, D.Id), isNull(PayoutHolds.ReleasedAt)))
    await Tx.insert(Outbox).values({ TenantId, AggregateId: D.Id, Topic: "DisputeResolved", Payload: { DisputeId: D.Id, Outcome: Outcome.Kind } })
    return D
  })
}
```

`CreateRefund(Tx, TenantId, PaymentId, AmountMinor, { Type, Id })` is the one function of `domains/billing/refunds.md`: it locks the payment, checks what is refundable and inserts a `pending` refund; the provider call runs after commit (`domains/payments-egypt/gateway-refunds-voids.md`), never inside this transaction. `DebitVendorForRefund` writes the vendor share and the commission reversal.

Other stacks: one transaction with the guarded status update first; everything after it runs once.

## Verify

- [ ] `[M]` Two parallel "open dispute" calls create one dispute.
- [ ] `[M]` Dispute plus return on one order never refund more than paid.
- [ ] `[S]` Opening a dispute lowers the vendor's next payout by the disputed amount; resolving releases it.
- [ ] `[S]` A vendor silent past `RespondBy` is escalated by the job exactly once.
- [ ] `[A]` A chargeback webhook for a disputed order attaches to it instead of opening a new one.

## Pitfalls

- **No payout hold** → vendor paid out, then disappears with the disputed money → hold on open.
- **Deadlines checked only when someone opens the page** → disputes stall forever → stored timestamps and a job.
- **Separate refund code for disputes** → double refunds with returns → one refund function with the payment lock.

## Related

`domains/marketplace/vendor-payouts.md` · `domains/marketplace/commissions.md` · `domains/billing/refunds.md` · `domains/commerce/returns.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/logistics/proof-of-delivery.md` · `backend/files/uploads.md` · `backend/reliability/background-jobs.md`
