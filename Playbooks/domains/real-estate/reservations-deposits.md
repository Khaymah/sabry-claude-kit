# Reservations and deposits

- **Situation:** turning a unit hold into a paid reservation (حجز الوحدة / مبلغ جدية الحجز / عربون): reservation deposit, deadline to sign the contract, extensions, expiry and forfeiture, refunds, deposit applied to the down payment, expressions of interest (EOI) before a launch with queue numbers, transfer of a reservation to another person; "العميل دفع الحجز بعد ما الحجز خلص", "الوحدة محجوزة باسم حد مدفعش".
- **Skip when:** the unit goes straight from hold to signed contract with no separate deposit (the hold flow in `domains/real-estate/units-inventory.md` is enough), or reservations are tracked outside the app.
- **Decision:** a reservation is a row tied to the unit's active claim that becomes `Active` (and the unit `Reserved`) only when cleared money of at least the required deposit arrives while the claim is still valid, in one transaction with guarded updates on both; it carries a stored contract deadline and a snapshotted refund policy, the deposit is a customer liability until it is applied to the down payment at signing or refunded or forfeited by an explicit settlement row; a launch's EOIs get queue numbers in the order their money cleared. Deposit amounts, deadlines, extension limits and forfeiture terms the owner or the reservation form states win over these defaults; the guarded unit transition, cleared money only, integer piasters and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Reservations recorded by staff after payment, manual deadline follow-up |
| Standard | Online or instant payments, deadline job, extensions, refund and forfeiture settlement, deposit applied at signing |
| Advanced | Launch EOIs with queue numbers and allocation, reservation transfers, broker-portal reservations |

## Rules

### Minimum — always, never cut

- `Reservations (TenantId, Number, UnitId, ClaimId, PartyId, AgentId, PriceMinor, PriceListId, RequiredDepositMinor, PaidMinor, Status, ContractDueAt, ExtensionCount, PolicySnapshot, Version)`; `Status` `PendingPayment → Active → Converted | Expired | Cancelled`. One live reservation per unit: partial unique index on `(TenantId, UnitId) WHERE "Status" IN ('PendingPayment','Active')`.
- Price and price list come from the hold claim's snapshot (`domains/real-estate/units-inventory.md`); a new price list never changes a reservation.
- Only cleared money counts: card, wallet and InstaPay on the verified callback, cash on the cashier's receipt, a cheque only when `Cleared` (`domains/real-estate/developer-sales-cheques.md`). A received cheque leaves the reservation `PendingPayment` and does not extend the hold.
- Activation is one transaction: lock the reservation, add the payment with `PaidMinor = "PaidMinor" + $1`, and if `PaidMinor ≥ RequiredDepositMinor` move the unit `Held → Reserved` with `WHERE "Status" = 'Held' AND "HeldBy" = <agent> AND "HoldExpiresAt" > now()`; no unit row → the money is kept as a customer credit for refund and the reservation is `Cancelled` with reason `HoldLost`, never attached to another unit.
- The deposit posts to a `CustomerDeposits` liability with the party, never to revenue (`domains/accounting/general-ledger.md`).
- Every read and write filters `TenantId`; brokers see only their own reservations (`backend/auth/scoped-access.md`).

### Standard — adds

- `ContractDueAt` is stored at activation as the end of the Cairo day N days later (default 14; `backend/data/time-zones.md`); an extension adds days, needs the sales-manager permission, and is capped (default 2) → `409 RESERVATION_EXTENSION_LIMIT`.
- A job expires reservations in batches of 500: `UPDATE … SET "Status" = 'Expired' WHERE "Id" IN (SELECT "Id" … WHERE "Status" = 'Active' AND "ContractDueAt" < now() ORDER BY "ContractDueAt" LIMIT 500 FOR UPDATE SKIP LOCKED) AND "Status" = 'Active' RETURNING`, releases each unit `Reserved → Available` (guarded on `Status = 'Reserved'`, with a release `UnitClaims` row) in the same transaction, and enqueues the settlement (`backend/reliability/background-jobs.md`).
- Contract signing requires `Status = 'Active'` (guarded update to `Converted`); after expiry it is `409 RESERVATION_EXPIRED`. At signing the deposit is applied to the down-payment installment by an allocation keyed `reservation:<Id>` (`domains/real-estate/payment-plans.md`), and the liability is cleared.
- Cancellation and expiry produce one `ReservationSettlements (ReservationId, RefundMinor, ForfeitMinor, Reason, ApprovedBy)` from the snapshotted policy (e.g. full refund within the cooling-off days, a stated forfeiture after); forfeiture moves the amount from the liability to other income only by this approved row. Refunds go through the refund flow with an idempotency key (`domains/billing/refunds.md`). Consumer-protection limits on forfeiture are confirmed with the owner's lawyer.
- Overpayment or a second payment for the same reservation stays as customer credit, applied at signing or refunded; it never raises the deposit silently.

### Advanced — adds

- EOIs: `Eois (TenantId, LaunchId, PartyId, Number, QueueNo, AmountMinor, Preferences, Status)`; `QueueNo` comes from `NextNumber(Tx, TenantId, "EOI:<LaunchId>", Year)` in the transaction that records the cleared payment, so the queue is the clearing order (`backend/data/ids-and-numbers.md`). Allocation on launch day follows `domains/real-estate/units-inventory.md`; an allocated EOI becomes a reservation with its amount as the first deposit; unallocated EOIs are refunded in a batch.
- Transfer to another person (spouse, relative) is a new reservation version with the new party, approval and a fee row; the deposit moves by a transfer entry.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Card payment confirmed while the 48 h hold is still valid | Reservation `Active`, unit `Reserved`, `ContractDueAt` stored, deposit in `CustomerDeposits` |
| Payment callback arrives after the hold expired and another agent holds the unit | No reservation; `Cancelled` with `HoldLost`, money kept as credit and refunded; the other agent's hold untouched |
| Customer pays 50,000.00 of a 100,000.00 deposit | `PendingPayment` with `PaidMinor` 5,000,000; the hold is not extended |
| Deposit by cheque on a 48 h hold | Stays `PendingPayment` until the cheque clears; if the hold lapses first, the rule above applies |
| Customer pays the deposit twice by InstaPay | Second payment is customer credit; applied at signing or refunded |
| Contract signed at 23:30 Cairo on the deadline day | Accepted: the deadline is the end of that Cairo day |
| Expiry job and contract signing at the same moment | Both are guarded updates on `Status = 'Active'`: one wins; signing after expiry gets `409 RESERVATION_EXPIRED` |
| Third extension requested with a cap of 2 | `409 RESERVATION_EXTENSION_LIMIT` |
| Launch: 2,000 cleared EOIs for 400 units | Queue numbers 1–2,000 in clearing order; allocation in that order; 1,600 refunds batched |
| Broker opens another brokerage's reservation id | `404 RESERVATION_NOT_FOUND` |
| Data at 100×: 30,000 active reservations | Expiry job uses partial index `("TenantId", "ContractDueAt") WHERE "Status" = 'Active'` and pages 500 per transaction |
| Twice / parallel: the gateway sends the success callback twice | Payment keyed by provider event id (`security/incoming-webhook-verification.md`); `PaidMinor` raised once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApplyClearedDeposit(Tx: TTx, TenantId: string, ReservationId: string, AmountMinor: bigint, DueDays: number) {
  const [R] = await Tx.update(Reservations).set({ PaidMinor: sql`${Reservations.PaidMinor} + ${AmountMinor}`, Version: sql`${Reservations.Version} + 1` })
    .where(and(eq(Reservations.TenantId, TenantId), eq(Reservations.Id, ReservationId), eq(Reservations.Status, "PendingPayment")))
    .returning()
  if (!R) return { Outcome: "Credit" as const }
  if (R.PaidMinor < R.RequiredDepositMinor) return { Outcome: "Partial" as const }
  const [Unit] = await Tx.update(Units).set({ Status: "Reserved" })
    .where(and(eq(Units.TenantId, TenantId), eq(Units.Id, R.UnitId), eq(Units.Status, "Held"), eq(Units.HeldBy, R.AgentId), gt(Units.HoldExpiresAt, sql`now()`)))
    .returning({ Id: Units.Id })
  if (!Unit) {
    await Tx.update(Reservations).set({ Status: "Cancelled", CancelReason: "HoldLost" })
      .where(and(eq(Reservations.TenantId, TenantId), eq(Reservations.Id, ReservationId)))
    return { Outcome: "HoldLost" as const }
  }
  await Tx.update(Reservations).set({
    Status: "Active",
    ContractDueAt: sql`((now() AT TIME ZONE 'Africa/Cairo')::date + ${DueDays}::int + 1)::timestamp AT TIME ZONE 'Africa/Cairo'`,
  }).where(and(eq(Reservations.TenantId, TenantId), eq(Reservations.Id, ReservationId)))
  return { Outcome: "Active" as const }
}
```

It runs inside the transaction that records the cleared payment, after the provider event was deduplicated. The same transaction closes the hold claim and writes the reservation's `UnitClaims` row (`domains/real-estate/units-inventory.md`); `DueDays` is an integer 1–90 checked before the call. `Credit` and `HoldLost` leave the money in `CustomerDeposits` as the party's credit and enqueue a refund. The deadline is computed in Postgres as midnight after day N in Cairo, then stored as an instant, so DST is handled by the zone database.

## Verify

- [ ] `[M]` A received but uncleared cheque never makes a reservation `Active`.
- [ ] `[M]` A payment after the hold was lost creates no reservation and a refundable credit.
- [ ] `[S]` Expiry and signing racing 50 times yield exactly one outcome each time.
- [ ] `[S]` At signing, the down-payment installment shows the deposit allocation and `CustomerDeposits` for the party returns to zero.
- [ ] `[A]` EOI queue numbers follow payment clearing order with no gaps or duplicates.

## Pitfalls

- **Reserving on "payment initiated"** → units blocked by abandoned checkouts → cleared money only.
- **Deposit booked as sales revenue** → revenue reversed on every cancellation → liability until signing or settlement.
- **Deadline as `now() + 14 days` in UTC** → expires at 02:00 Cairo on the wrong day → end of the Cairo day, stored.

## Related

`domains/real-estate/units-inventory.md` · `domains/real-estate/payment-plans.md` · `domains/real-estate/contracts.md` · `domains/real-estate/developer-sales-cheques.md` · `domains/billing/refunds.md` · `backend/data/time-zones.md` · `backend/data/ids-and-numbers.md`