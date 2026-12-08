# Cash drawer shifts

- **Situation:** cashier shifts (وردية) on a POS: opening float (عهدة / فكة), cash sales and change, pay-ins and pay-outs (مصروف من الدرج), safe drops, blind close (the cashier counts without seeing the expected amount), over/short (عجز / زيادة), end-of-day (Z) report.
- **Skip when:** the business takes no cash at all (cards and wallets only); card settlement matching is `domains/fintech/reconciliation.md`.
- **Decision:** a drawer has at most one open shift, and every cash effect is an append-only `CashMovements` row on that shift written in the same transaction as the sale, refund or payout that caused it; expected cash is the sum of movements, the cashier's count is captured blind, the variance is stored once at close, and a closed shift is immutable. Thresholds, approval rules and denominations the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One drawer, one cashier per day, expected vs counted at close |
| Standard | Several drawers and cashiers, pay-outs with approval, blind close, safe drops |
| Advanced | Many branches, cash pickups to the bank, CCTV/audit integration, denomination tracking per drop |

## Rules

### Minimum — always, never cut

- `Shifts (TenantId, BranchId, DrawerId, CashierId, BusinessDate, Status, OpenedAt, ClosedAt, OpeningFloatMinor, CountedMinor, ExpectedMinor, VarianceMinor)`; one open shift per drawer: partial unique index `(TenantId, DrawerId) WHERE "Status" = 'Open'`.
- `CashMovements (TenantId, ShiftId, Kind, AmountMinor, ReferenceType, ReferenceId, CreatedBy, Reason)`, signed amounts set by the server from `Kind` and the server-side record (a pay-in or pay-out amount typed at the POS is a positive integer under the tenant's ceiling, never a signed value from the client), `Kind` in `Float`, `Sale`, `Change`, `Refund`, `PayIn`, `PayOut`, `Drop`, `Pickup`, `Adjustment`. Unique `(TenantId, ReferenceType, ReferenceId, Kind)` so a retried sale posts once.
- A cash payment, cash refund or payout writes its movement in the same transaction, after locking the shift row with `Status = 'Open'`; no open shift → `409 NO_OPEN_SHIFT`.
- `Expected = SUM(AmountMinor)` of the shift's movements. Never a running total typed or edited by a user.
- A cashier opens, posts to and closes only his own shift (id from the session); another cashier's or another branch's shift id is `404`. Counted amounts are non-negative integers.
- Closed shifts are read-only. A later correction is an `Adjustment` movement on the current open shift with a reference to the closed one and an approver (`backend/data/audit-log.md`).

### Standard — adds

- Blind close: the close request carries only the counted amount (or denominations); the server computes expected and variance and returns them after saving. The UI never shows expected before submission.
- Close is a guarded transition `Open → Closed` that locks the shift, rejects new movements from that point, and stores `ExpectedMinor`, `CountedMinor`, `VarianceMinor` once.
- Variance above the threshold (default 50.00 EGP, owner's value wins) puts the shift in `PendingReview` until a manager acknowledges with a note.
- Pay-outs above the threshold need a manager approval captured as a separate credential check on the server (`backend/auth/rbac.md`); the approver cannot be the cashier.
- Card, wallet and InstaPay tenders are recorded on the shift for the Z report but never affect expected cash.
- The Z report is generated from movements and closed orders of the business date; printing it twice shows the same numbers and "COPY".

### Advanced — adds

- Denomination counts at open and close stored as rows; safe drops record denominations and a bag number.
- Cash pickups from the safe to the bank reconcile against bank deposit slips.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Opening a second shift on a drawer that has one open | `409 SHIFT_ALREADY_OPEN` from the partial unique index |
| Cash sale submitted while the close request is committing | Both lock the shift row; if close wins, the sale gets `409 NO_OPEN_SHIFT` and is retried on the next shift |
| Cash 500.00 tendered on 437.50 | `Sale +500.00` and `Change −62.50`, or one `+437.50` row; one convention, stated in code |
| Customer pays 200 cash and 237.50 card | Only 200.00 enters the drawer's expected |
| Cashier closes with counted 9,950.00, expected 10,000.00 | Variance −50.00 stored; at the threshold → `Closed`; above → `PendingReview` |
| Manager tries to edit a closed shift's float | `409 SHIFT_CLOSED`; correction is an adjustment on the current shift |
| Shift opened at 18:00, closed at 02:30 | `BusinessDate` is the opening date; all its sales report on that date |
| Refund of yesterday's cash sale | Cash leaves today's open drawer; the movement is on today's shift (`domains/restaurants/voids-refunds.md`) |
| Cashier submits a close for another cashier's shift id | Filtered by tenant and `CashierId`: `404 SHIFT_NOT_FOUND`, expected amount never revealed |
| Data at 100×: 300 branches × 3 shifts a day, ~300M movements a year | Index `("ShiftId")` so a close sums only its own few hundred rows; reports aggregate per shift at close into `ShiftTotals`; nothing re-sums a year of movements |
| Twice / parallel: close submitted twice (double tap) | Guarded `UPDATE … WHERE "Status" = 'Open'`: one close; the second returns the stored result |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostCash(Tx: TTx, TenantId: string, DrawerId: string, Kind: TCashKind, AmountMinor: bigint, Ref: { Type: string; Id: string }, UserId: string) {
  const [Shift] = await Tx.select().from(Shifts)
    .where(and(eq(Shifts.TenantId, TenantId), eq(Shifts.DrawerId, DrawerId), eq(Shifts.Status, "Open"))).for("update")
  if (!Shift) throw new AppError("NO_OPEN_SHIFT", 409)
  await Tx.insert(CashMovements).values({ TenantId, ShiftId: Shift.Id, Kind, AmountMinor, ReferenceType: Ref.Type, ReferenceId: Ref.Id, CreatedBy: UserId })
    .onConflictDoNothing({ target: [CashMovements.TenantId, CashMovements.ReferenceType, CashMovements.ReferenceId, CashMovements.Kind] })
  return Shift
}

export async function CloseShift(TenantId: string, ShiftId: string, CashierId: string, CountedMinor: bigint, Threshold: bigint) {
  if (CountedMinor < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "CountedMinor", Code: "too_small" }])
  return db.transaction(async (Tx) => {
    const [S] = await Tx.select().from(Shifts).where(and(eq(Shifts.TenantId, TenantId), eq(Shifts.Id, ShiftId), eq(Shifts.CashierId, CashierId))).for("update")
    if (!S) throw new AppError("SHIFT_NOT_FOUND", 404)
    if (S.Status !== "Open") return S
    const [Sum] = await Tx.select({ Expected: sql<bigint>`COALESCE(SUM(${CashMovements.AmountMinor}), 0)`.mapWith(BigInt) })
      .from(CashMovements).where(and(eq(CashMovements.TenantId, TenantId), eq(CashMovements.ShiftId, ShiftId)))
    const Variance = CountedMinor - Sum.Expected
    const Abs = Variance < 0n ? -Variance : Variance
    const [Closed] = await Tx.update(Shifts).set({
      Status: Abs > Threshold ? "PendingReview" : "Closed", ClosedAt: sql`now()`,
      ExpectedMinor: Sum.Expected, CountedMinor, VarianceMinor: Variance,
    }).where(and(eq(Shifts.TenantId, TenantId), eq(Shifts.Id, ShiftId))).returning()
    return Closed
  })
}
```

`PendingReview` counts as closed for new movements: `PostCash` accepts only `Open`.

## Verify

- [ ] `[M]` A second open shift on one drawer fails at the database.
- [ ] `[M]` Expected cash equals float + cash sales − change − refunds + pay-ins − pay-outs − drops in a scripted shift.
- [ ] `[S]` The close response is the first time expected is visible; the open-shift API never returns it to a cashier role.
- [ ] `[S]` A sale racing a close either lands in the shift before close or fails with 409, never after close.
- [ ] `[A]` Denomination totals equal the counted amount.

## Pitfalls

- **A `CashInDrawer` column updated by the app** → lost updates and no audit → movements summed.
- **Showing expected before the count** → cashiers "match" the number → blind close.
- **Refunds of old sales posted to the original (closed) shift** → closed reports change → post to the current shift.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/voids-refunds.md` · `backend/data/money.md` · `backend/data/concurrency.md` · `backend/auth/rbac.md` · `domains/fintech/reconciliation.md`
