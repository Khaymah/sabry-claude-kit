# POS voids and refunds

- **Situation:** removing items or cancelling a check on a restaurant POS (void / الغاء صنف), refunding a closed and paid check (مرتجع), manager approval with a PIN or card, refunds after the shift or the day was closed, how voids and refunds show in sales, tax and cashier reports, "الكاشير بيلغي اصناف بعد ما العميل يدفع".
- **Skip when:** online orders refunded through the gateway with no POS: `domains/billing/refunds.md` and `domains/payments-egypt/gateway-refunds-voids.md`.
- **Decision:** a void removes a line from an open check and a refund returns money on a closed one; both are append-only rows with a reason code, the actor and, where the policy requires, a manager approval verified on the server, and neither edits a closed check, closed shift or past business date: refunds post to today's open shift and business date and reports show gross, voids, refunds and net separately. Approval thresholds, reason codes and what needs a manager the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, owner-cashier, voids and refunds logged with a reason |
| Standard | Staff cashiers, manager approval rules, refunds across shifts, void reports |
| Advanced | Many branches, loss-prevention alerts, fiscal/e-receipt credit notes |

## Rules

### Minimum — always, never cut

- A void is a status change on the line (`Active → Voided`) plus a `Voids (LineId, Reason, Quantity, ActorId, ApprovedBy, CreatedAt)` row; the line is never deleted and its amount leaves the totals by recomputation (`domains/restaurants/pos-orders.md`).
- A closed check is never edited or re-opened by default. Money back is a `Refunds (OrderId, Lines, AmountMinor, Tender, Reason, ActorId, ApprovedBy, ShiftId, BusinessDate)` row.
- Refundable amount per check = paid − earlier refunds, checked in the same transaction with the order row locked (`backend/data/money.md`); above it → `409 REFUND_EXCEEDS_PAID`.
- Approval is verified on the server: the approver's credential (PIN, card, password) is checked in the same request, the approver must hold the permission (`backend/auth/rbac.md`) and must not be the requester. A client flag `approved: true` is ignored. PINs are stored with a slow salted hash (argon2id or bcrypt), compared by the library, and 5 wrong PINs lock that approver for 15 minutes across all terminals.
- Every void and refund is audited with before/after amounts (`backend/data/audit-log.md`).

### Standard — adds

- Policy table: `VoidPolicies (BranchId, Stage, NeedsApproval, MaxAmountMinor)`, `Stage` in `BeforeSend`, `AfterSend`, `AfterPayment`; default: before send free, after send manager, refunds always manager.
- A void after send triggers a VOID kitchen ticket and a waste or reversal movement (`domains/restaurants/kitchen-tickets.md`, `domains/restaurants/recipes-stock.md`).
- A paid check cannot be voided; the API returns `409 ORDER_PAID_USE_REFUND`.
- Refund posts cash out of the **current** open drawer shift (`domains/restaurants/cash-drawer-shifts.md`) and to today's business date; the original day's sales report is unchanged and today's shows the refund. Card refunds go through the terminal or gateway with an idempotency key (`domains/payments-egypt/gateway-refunds-voids.md`).
- Refund amounts per line include the line's share of order discounts, service and VAT using the original allocation; VAT is reversed from the stored per-line tax, not recomputed at today's rate (`domains/billing/vat-egypt.md`).
- Refund tender defaults to the original tender; cash refund of a card payment needs the owner's rule. With mixed tenders the refund is allocated per payment (`RefundAllocations`, `backend/data/money.md`), so no payment is refunded beyond its own amount.
- `Refunds` has a unique `(TenantId, IdempotencyKey)`; a repeated key returns the existing refund.
- Reports: gross sales (before voids), voids by stage and reason, refunds by date posted, net = gross − voids − refunds; cashier-level void counts and amounts.

### Advanced — adds

- Alerts on patterns: voids after payment attempts, voids above N% of a cashier's sales, refunds without a customer present.
- Fiscal e-receipts: a refund issues a return receipt referencing the original receipt number (`domains/restaurants/receipts.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Waiter removes an unsent item | Line voided with reason, no approval; totals recomputed |
| Cashier voids a sent item with his own PIN as approver | `403 SELF_APPROVAL_NOT_ALLOWED` |
| Manager PIN wrong three times | `401`; rate-limited per terminal (`backend/reliability/rate-limit.md`); the fifth wrong PIN locks that approver everywhere for 15 minutes |
| Cashier sends an order id of another tenant or branch | Scoped lookup finds nothing: `404 ORDER_NOT_FOUND` |
| Refund of yesterday's check, yesterday's shift closed | Refund posts to today's open shift and business date; yesterday's Z report unchanged |
| Partial refund of one burger from a check with 10% discount and 12% service | Refund = burger's net share after discount + its service + its VAT, from stored allocations |
| Two refunds of 300.00 on a 500.00 paid check at once | Order row locked: first succeeds, second gets `409 REFUND_EXCEEDS_PAID` with 200.00 refundable |
| Card refund times out at the terminal | Refund row `Pending`; retried with the same key; never a cash refund on top |
| Refund requested at another branch | Allowed only if the owner enables cross-branch refunds; posts to the refunding branch's shift with a reference |
| Data at 100×: void report for 300 branches over a month | Voids and refunds indexed `(BranchId, BusinessDate)`; report aggregates by day, not by scanning lines |
| Twice / parallel: "refund" double-tapped | Same idempotency key; the order row lock serialises them and the second finds the first refund by key and returns it: one row, one cash movement |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RefundCheck(Ctx: TCtx, OrderId: string, AmountMinor: bigint, Reason: string, Approval: { UserId: string; Pin: string }) {
  if (AmountMinor <= 0n) throw new AppError("INVALID_AMOUNT", 400)
  const Approver = await VerifyApprover(Ctx.TenantId, Approval.UserId, Approval.Pin, "pos.refund")
  if (Approver.Id === Ctx.UserId) throw new AppError("SELF_APPROVAL_NOT_ALLOWED", 403)
  return db.transaction(async (Tx) => {
    const [O] = await Tx.select().from(Orders)
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.BranchId, Ctx.BranchId), eq(Orders.Id, OrderId))).for("update")
    if (!O) throw new AppError("ORDER_NOT_FOUND", 404)
    if (O.Status !== "Closed") throw new AppError("ORDER_NOT_REFUNDABLE", 409)
    const [Prev] = await Tx.select().from(Refunds).where(and(eq(Refunds.TenantId, Ctx.TenantId), eq(Refunds.IdempotencyKey, Ctx.RequestKey)))
    if (Prev) return Prev
    const [Done] = await Tx.select({ Sum: sql<bigint>`COALESCE(SUM(${Refunds.AmountMinor}), 0)`.mapWith(BigInt) })
      .from(Refunds).where(and(eq(Refunds.TenantId, Ctx.TenantId), eq(Refunds.OrderId, OrderId)))
    if (AmountMinor > O.PaidMinor - Done.Sum) throw new AppError("REFUND_EXCEEDS_PAID", 409, { Refundable: (O.PaidMinor - Done.Sum).toString() })
    const Shift = await PostCash(Tx, Ctx.TenantId, Ctx.DrawerId, "Refund", -AmountMinor, { Type: "Refund", Id: Ctx.RequestKey }, Ctx.UserId)
    const [R] = await Tx.insert(Refunds).values({
      TenantId: Ctx.TenantId, OrderId, AmountMinor, Reason, ActorId: Ctx.UserId, ApprovedBy: Approver.Id,
      ShiftId: Shift.Id, BusinessDate: Shift.BusinessDate, IdempotencyKey: Ctx.RequestKey,
    }).returning()
    return R
  })
}
```

`O.PaidMinor` is what the check actually collected, net of cash change (set at close by `domains/restaurants/pos-orders.md`), so change handed back is never refundable. The branch filter is dropped only where the owner enabled cross-branch refunds. Shown for a cash refund; a card refund calls the terminal or gateway through the outbox with the same key.

## Verify

- [ ] `[M]` A paid check cannot be voided; a closed check cannot be edited.
- [ ] `[M]` Self-approval and a forged `approved` flag both fail.
- [ ] `[S]` A refund of a closed-day check leaves that day's report unchanged and appears on today's.
- [ ] `[S]` Parallel refunds never exceed the paid amount.
- [ ] `[A]` A refund issues a return receipt referencing the original number.

## Pitfalls

- **Re-opening closed checks to "fix" them** → closed shifts and tax totals change → refund rows.
- **Approval checked in the client** → any cashier approves himself → server-side credential check.
- **Deleting voided lines** → no void report, theft invisible → status plus void row.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/kitchen-tickets.md` · `domains/billing/refunds.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `backend/auth/rbac.md` · `backend/data/audit-log.md`
