# Vendor payouts

- **Situation:** paying marketplace vendors their earnings: when a sale becomes payable (after delivery plus a holding period), weekly payout runs, commission and fees deducted, refunds after payout making the vendor balance negative, payout holds during disputes, vendor statement.
- **Skip when:** the payment provider splits and settles to vendors itself. The generic payout mechanics (unique period key, bank details snapshot and cooling, failed and returned transfers, provider idempotency) are `domains/fintech/payouts.md`; this file adds what a marketplace puts before them.
- **Decision:** each vendor has a ledger whose entries are `Pending` until their release date (`DeliveredAt` + holding days, in Cairo days) and `Available` after; a payout run pays only the available balance net of commission, fees, refunds and holds, and a negative available balance is carried forward and recovered from later earnings, never charged to the vendor's bank automatically.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Manual payouts from a vendor balance report, earnings counted after delivery |
| Standard | Holding period, scheduled runs, refunds after payout, negative balances, dispute holds, statements |
| Advanced | Rolling reserves for risky vendors, per-vendor schedules, debt collection by invoice, multi-currency |

## Rules

### Minimum — always, never cut

- Money and ledger rules from `backend/data/money.md` (Advanced) and `domains/fintech/wallets.md`: signed append-only `VendorLedgerEntries`, `bigint` minor units, cached balances changed in the same transaction. One deliberate difference: `AvailableMinor` has no `>= 0` `CHECK`, because a refund after payout may push it negative (Standard); a payout itself still never takes more than the positive payable amount (`domains/fintech/payouts.md`).
- Earnings are recorded per vendor order line at delivery: `Sale` (+ the line's `CommissionBaseMinor`: price after vendor-funded discounts only, excluding VAT) and `Commission` (−) entries (`domains/marketplace/commissions.md`), with unique `(TenantId, VendorId, ReferenceType, ReferenceId, Kind)` so a replayed delivery event writes once and co-sellers of one line (`domains/education/instructor-payouts-course-marketplace.md`) each get their entry.
- Vendors read only their own ledger, statements and payouts (`VendorId` from the session, with `TenantId`, in every `WHERE`); another vendor's id → 404. Statement date ranges are bounded (at most 12 months per request) and the entry list is keyset-paginated.
- Nothing is payable before the customer could no longer cancel: entries become available only after the vendor order is `Delivered` (not `Paid`).
- The payout itself, its states, bank details and failures follow `domains/fintech/payouts.md`.

### Standard — adds

- Each entry has `ReleaseOn date` = Cairo date of `DeliveredAt` + `HoldingDays` (for vendors this replaces the `CreatedAt`-based holding sum of `domains/fintech/payouts.md`) (config per tenant or vendor, default 14 = the return window, `domains/commerce/returns.md`); a daily job moves due entries' amounts from `PendingBalance` to `AvailableBalance`, each move guarded by `WHERE "ReleasedAt" IS NULL`.
- Refunds and chargebacks write negative entries for the vendor's share (sale amount minus reversed commission) at once, against `AvailableBalance` if the sale was released, otherwise against `PendingBalance` with the sale's `ReleaseOn`. The choice is made after locking the vendor balance row (the release job locks it too), so a release running at the same moment cannot leave the refund in the wrong bucket; a pending refund with a past `ReleaseOn` is netted by the next release run.
- Negative available balance is allowed (a `Debt` state), shown on the vendor's statement, recovered by netting future releases first; a vendor whose debt passes a threshold or ages beyond N days goes to a collection flow (invoice, manual), never an automatic bank debit.
- Payout run amount = `AvailableBalance` at the run's cutoff minus active holds; nothing is paid when that is below the minimum or ≤ 0.
- Holds: an open dispute (`domains/marketplace/disputes.md`) places a `Hold` row for the disputed amount on that vendor; holds lower payable balance without moving ledger money; resolution releases or converts them to a refund entry.
- Vendor statement per period: opening balance, sales, commissions, refunds, fees, payouts, closing balance; built from the ledger by `(VendorId, CreatedAt)` and always reconciles to the cached balances.
- A vendor that is suspended or closing keeps earning releases but payouts pause until finance approves (`backend/auth/rbac.md`).

### Advanced — adds

- Rolling reserve: X% of each sale held for N days for risky vendors; a `Reserve` entry and its scheduled release entry, both visible on the statement.
- Per-vendor payout schedule (weekly, biweekly, monthly) stored on the vendor; the period key in the payout includes the schedule.
- Currency per vendor ledger; a vendor selling in two currencies has two ledgers and two payouts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Delivered 2026-12-01 at 23:30 Cairo, holding 14 days | `ReleaseOn` = 2026-12-15 (Cairo date of delivery + 14); released by the job on that Cairo morning |
| Customer returns the item on day 10 | Refund entry hits `PendingBalance`; the sale never becomes payable for that amount |
| Refund 5 days after the payout was sent | Negative entry on `AvailableBalance`; balance −250.00; next week's releases cover it first; no bank reversal |
| Vendor with −250.00 available and 400.00 released this week | Payout run pays 150.00 if ≥ minimum; else carries 150.00 over |
| Open dispute of 300.00 on a vendor with 1,000.00 available | Payout run pays 700.00; the hold stays until the dispute closes |
| Delivery event replayed by the courier | Unique `(TenantId, VendorId, ReferenceType, ReferenceId, Kind)`: one `Sale` entry |
| Vendor order cancelled after delivery was wrongly marked | Reversing entries for sale and commission; the release job skips reversed entries |
| Holding days changed from 14 to 7 | New deliveries only; existing entries keep their stored `ReleaseOn` |
| Vendor A calls `/statements?vendorId=B` | Query parameter ignored; `VendorId` comes from the session; a statement id of B → `404` |
| Data at 100×: 20k vendors, 5M entries per month | Release job finds due vendors through partial index `(ReleaseOn) WHERE "ReleasedAt" IS NULL`, then releases per vendor on `(TenantId, VendorId, ReleaseOn) WHERE "ReleasedAt" IS NULL` in its own short transaction; payout run per vendor in its own transaction; statements read `(TenantId, VendorId, CreatedAt)` |
| Twice / parallel: release job and a refund touch the same vendor at once | Both use relative updates on the vendor balance row; release guarded per entry by `ReleasedAt IS NULL`; the final balance equals the ledger sum |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReleaseDueEarnings(TenantId: string, VendorId: string, Today: string) {
  return db.transaction(async (Tx) => {
    await Tx.select({ Id: VendorBalances.VendorId }).from(VendorBalances)
      .where(and(eq(VendorBalances.TenantId, TenantId), eq(VendorBalances.VendorId, VendorId))).for("update")
    const Released = await Tx.update(VendorLedgerEntries)
      .set({ ReleasedAt: sql`now()` })
      .where(and(eq(VendorLedgerEntries.TenantId, TenantId), eq(VendorLedgerEntries.VendorId, VendorId), lte(VendorLedgerEntries.ReleaseOn, Today), isNull(VendorLedgerEntries.ReleasedAt), eq(VendorLedgerEntries.Bucket, "Pending")))
      .returning({ Amount: VendorLedgerEntries.AmountMinor })
    const Total = Released.reduce((S, E) => S + E.Amount, 0n)
    if (Total === 0n) return 0n
    await Tx.update(VendorBalances)
      .set({ PendingMinor: sql`${VendorBalances.PendingMinor} - ${Total}`, AvailableMinor: sql`${VendorBalances.AvailableMinor} + ${Total}` })
      .where(and(eq(VendorBalances.TenantId, TenantId), eq(VendorBalances.VendorId, VendorId)))
    return Total
  })
}

export async function PayableAmount(Tx: TTx, TenantId: string, VendorId: string) {
  const [Row] = await Tx.execute<{ Payable: bigint }>(sql`
    SELECT B."AvailableMinor" - COALESCE((SELECT SUM(H."AmountMinor") FROM "PayoutHolds" H
      WHERE H."TenantId" = ${TenantId} AND H."VendorId" = ${VendorId} AND H."ReleasedAt" IS NULL), 0) AS "Payable"
    FROM "VendorBalances" B WHERE B."TenantId" = ${TenantId} AND B."VendorId" = ${VendorId} FOR UPDATE OF B`)
  return Row ? BigInt(Row.Payable) : 0n
}
```

The guarded `UPDATE … RETURNING` both claims and sums the entries, so a second run releases nothing. `PayableAmount` runs inside the payout transaction of `domains/fintech/payouts.md`, with the balance row locked.

Other stacks: any ledger; keep per-entry release guards and holds outside the ledger.

## Verify

- [ ] `[M]` A delivered-then-cancelled order never reaches a payout.
- [ ] `[S]` Running the release job twice on one day moves each entry once.
- [ ] `[S]` A refund after payout leaves a negative available balance that the next release nets.
- [ ] `[S]` An open dispute hold lowers the payout by exactly its amount.
- [ ] `[A]` Reserve entries are released on their date and appear on the statement.

## Pitfalls

- **Paying on `Paid` instead of `Delivered` + holding** → paying for orders that get returned → release dates.
- **Clamping the balance at zero after a late refund** → the platform silently absorbs refunds → carry negative balances.
- **Holds as ledger debits** → statements show money moving that didn't → separate hold rows.

## Related

`domains/fintech/payouts.md` · `domains/fintech/wallets.md` · `domains/marketplace/commissions.md` · `domains/marketplace/disputes.md` · `domains/commerce/returns.md` · `backend/data/money.md` · `backend/reliability/background-jobs.md`
