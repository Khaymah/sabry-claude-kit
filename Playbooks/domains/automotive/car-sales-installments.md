# Car sales and installments (dealer)

- **Situation:** a car showroom or dealer (معرض عربيات / موزع): stock by chassis number, reservation deposit (عربون / حجز), price list changes from the importer before delivery, accessories and "over price" (اوفر برايس), trade-in of the old car, cash, bank car loan or in-house installments (تقسيط من المعرض) with post-dated cheques, licensing and compulsory insurance fees, title held until the last installment (حظر بيع لصالح المعرض او البنك), cancelling a deal.
- **Skip when:** a classifieds site where buyers and sellers deal directly; rental cars (`domains/booking/rentals-equipment-vehicles.md`); the business lends without selling the car (`domains/fintech/installments.md` and a consumer-finance licence question for the lawyer).
- **Decision:** each car in stock is one VIN-keyed unit moved `InStock → Reserved → Sold → Delivered` by guarded updates, so it can be reserved or sold once; a deal snapshots the price rule (fixed at reservation, or the list price on delivery when the contract says so), every line (car, accessories, markup, pass-through fees) and the payment plan; in-house installments are a fixed schedule generated once (`domains/fintech/installments.md`), bank financing is a receivable from the bank, and delivery requires the deal fully paid or the financing confirmed, with the lien released only after the last money has cleared. Deposit rules, price rules, penalties and lien steps are the contract's and the owner's lawyer's; the guarded unit status, snapshots and integer money are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One showroom, cash sales and deposits, cars tracked by chassis number |
| Standard | Several branches, bank financing, in-house installments with cheques, trade-ins, price-change clauses, commissions |
| Advanced | Distributor with sub-dealers, allocation of incoming shipments to waiting deposits, thousands of active installment contracts |

## Rules

### Minimum — always, never cut

- `DealerUnits(TenantId, BranchId, VehicleId, ModelId, Colour, Status ('InTransit','InStock','Reserved','Sold','Delivered','Demo'), ListPriceMinor, Version)`; the vehicle by VIN or chassis (`domains/automotive/vehicle-history.md`); every status move is a guarded update (`backend/workflows/state-machines.md`).
- Reserving is `UPDATE … SET "Status" = 'Reserved', "DealId" = $d WHERE "Status" = 'InStock' AND "TenantId" = $t RETURNING`; no row → `409 VEHICLE_NOT_AVAILABLE`. A partial unique index on active reservations per unit is the backstop.
- A reservation has `ReservedUntil` on the unit and a deposit refund rule snapshotted (`Refundable`, `RefundFeeMinor`, `NonRefundable`); a job expires it and returns the unit to `InStock` with the same guarded update; paying the balance after expiry → `409 RESERVATION_EXPIRED`.
- `Deals(TenantId, Number, CustomerId, UnitId, PriceRule ('FixedAtReservation','ListAtDelivery'), Status, Version)` with lines `DealLines(Kind ('Vehicle','Accessory','Markup','LicensingFee','CompulsoryInsurance','TradeInCredit','Discount'), AmountMinor)`; markups and accessories are visible lines, never hidden in the car price. Pass-through fees (licensing, compulsory insurance, plates) post to their own accounts as collected on behalf of others, as the accountant confirms.
- Only cleared money counts as paid: a cheque counts when it clears (`domains/accounting/cheques-post-dated.md`), a transfer when it reaches the bank.
- Every query filters `TenantId` and the user's branches; another branch's or tenant's deal or unit → `404`.

### Standard — adds

- Price rule `ListAtDelivery`: an importer price change before delivery makes a new deal version with the new price; the customer accepts it (signature or OTP) or cancels and the deposit is refunded under the snapshotted rule; delivery on the old version after a change → `409 SUBJECT_CHANGED`.
- Bank financing: the deal stores the bank, the approved loan amount and status (`Applied → Approved → Disbursed`); the down payment is the customer's line, the loan amount a receivable from the bank; delivery needs `Disbursed`, or the bank's signed undertaking recorded if the owner accepts that.
- In-house installments: down payment then a schedule built once from the financed amount (`domains/fintech/installments.md`), with each post-dated cheque linked to its installment; the deal is `Sold` at contract, but title stays reserved for the dealer until the last installment clears. Whether the dealer may sell on its own installments without a consumer-finance licence, and any cap on markup, are the owner's lawyer's answers, kept as a dated settings row.
- Lien release: when every installment is paid with cleared money, a `LienReleases` task is created (letter to the traffic unit, documents to the customer); never created on a payment that may still bounce.
- Trade-in: the old car gets a valuation row and becomes a stock unit with its own VIN (`InStock` after inspection); its value is a `TradeInCredit` line; a valuation above the balance is paid out to the customer as a refund line, never a negative balance.
- Cancellation after contract: refund = cleared payments − the contract's penalty − non-refundable fees already paid out; the unit returns to `InStock` (or `Demo` if driven) in the same transaction; sales commission is clawed back (`domains/hr/bonuses-commissions.md`).
- Delivery: `Sold → Delivered` precondition is balance zero (or financing disbursed), licensing done or explicitly waived, and a delivery odometer reading recorded; the handover form is signed.

### Advanced — adds

- Allocation of an incoming shipment to waiting deposits by deposit date and the colour or trim requested, with a queue row per deposit and an offer expiry (like `domains/booking/waitlists.md`).
- Sub-dealer stock and margins as separate tenants or branches with transfer documents (`domains/inventory/transfers.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two salespeople reserve the same chassis at once | One guarded update matches; the other gets `409 VEHICLE_NOT_AVAILABLE` |
| Reservation expired yesterday, customer pays the balance today | `409 RESERVATION_EXPIRED`; reserve again if the unit is still `InStock`; the deposit follows its rule |
| Importer raises prices 5% before delivery, contract `FixedAtReservation` | Deal price unchanged |
| Same with `ListAtDelivery` | New deal version; customer accepts or cancels with the deposit refunded per the snapshotted rule |
| Price 1,250,000.00, down payment 250,000.00, 36 in-house installments | Financed 1,000,000.00: 27,777.77 × 35 and 27,778.05 last; sum exact |
| Bank approved the loan, not yet disbursed | Delivery → `409 PRECONDITION_FAILED { Financing: "Approved" }` unless the owner's undertaking rule is recorded |
| Last installment paid by a cheque deposited today | Lien release waits until the cheque clears; a bounce reopens the installment |
| Trade-in valued 400,000.00 against a balance of 350,000.00 | Balance zero and a 50,000.00 refund line to the customer |
| Deposit amount `"-5000"` or more than 15 digits | `400 VALIDATION_FAILED` |
| User of branch A opens a deal of branch B | `404 DEAL_NOT_FOUND` |
| Data at 100×: 50,000 units, 20,000 active installment deals | Units indexed `(TenantId, BranchId, Status, ModelId)`; due installments through the partial index of `domains/fintech/installments.md`; stock screen paged by keyset |
| Twice / parallel: deposit webhook delivered twice | Payment keyed by the provider's id (`backend/reliability/idempotency.md`); one deposit, one reservation |
| Twice / parallel: delivery clicked twice | Guarded `Sold → Delivered`: one delivery record; the second matches no row, re-reads the deal and answers `200` with it, writing nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReserveUnit(Ctx: { TenantId: string; BranchId: string; UserId: string }, UnitId: string, DealId: string, HoldHours: number) {
  if (!Number.isInteger(HoldHours) || HoldHours < 1 || HoldHours > 24 * 30) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "HoldHours", Code: "out_of_range" }])
  return Db.transaction(async (Tx) => {
    const [Deal] = await Tx.select({ Id: Deals.Id, Status: Deals.Status }).from(Deals)
      .where(and(eq(Deals.TenantId, Ctx.TenantId), eq(Deals.BranchId, Ctx.BranchId), eq(Deals.Id, DealId))).for("update")
    if (!Deal) throw new AppError("DEAL_NOT_FOUND", 404)
    if (Deal.Status !== "Draft") throw new AppError("INVALID_TRANSITION", 409, { Current: Deal.Status })
    const [Unit] = await Tx.update(DealerUnits)
      .set({ Status: "Reserved", DealId, ReservedUntil: sql`now() + make_interval(hours => ${HoldHours}::int)`, Version: sql`${DealerUnits.Version} + 1` })
      .where(and(eq(DealerUnits.TenantId, Ctx.TenantId), eq(DealerUnits.BranchId, Ctx.BranchId), eq(DealerUnits.Id, UnitId), eq(DealerUnits.Status, "InStock")))
      .returning({ ListPriceMinor: DealerUnits.ListPriceMinor })
    if (!Unit) throw new AppError("VEHICLE_NOT_AVAILABLE", 409)
    await Tx.update(Deals).set({ Status: "Reserved", UnitId, PriceSnapshotMinor: Unit.ListPriceMinor })
      .where(and(eq(Deals.TenantId, Ctx.TenantId), eq(Deals.Id, DealId), eq(Deals.Status, "Draft")))
    await Enqueue(Tx, Ctx.TenantId, "ReservationCreated", { DealId, UnitId })
  })
}

export async function MarkDelivered(Ctx: { TenantId: string; BranchId: string }, DealId: string) {
  const Rows = await Db.execute<{ Id: string }>(sql`
    UPDATE "Deals" D SET "Status" = 'Delivered', "DeliveredAt" = now()
    WHERE D."TenantId" = ${Ctx.TenantId} AND D."BranchId" = ${Ctx.BranchId} AND D."Id" = ${DealId} AND D."Status" = 'Sold'
      AND (D."BalanceMinor" = 0 OR D."FinancingStatus" = 'Disbursed') AND D."DeliveryOdometerKm" IS NOT NULL
      AND D."LicensingStatus" IN ('Done', 'Waived')
    RETURNING D."Id"`)
  if (!Rows.length) throw new AppError("PRECONDITION_FAILED", 409)
}
```

`MarkDelivered` moves the unit `Sold → Delivered` in the same transaction in real code and, on no row, re-reads the deal to answer `404`, `200` (already delivered) or `409` with the failing condition, as `backend/workflows/state-machines.md` does. `BalanceMinor` is a cached column changed only with each cleared payment row.

Other stacks: the same guarded statements; a DMS product still needs the VIN-level reservation guard.

## Verify

- [ ] `[M]` Twenty parallel reservations of one unit give one success.
- [ ] `[M]` An expired reservation returns the unit to `InStock` and refuses the balance payment with 409.
- [ ] `[S]` A `ListAtDelivery` price change forces a new deal version before delivery.
- [ ] `[S]` Delivery is refused with an unpaid balance and allowed after disbursement.
- [ ] `[S]` Lien release is created only after the last installment's cheque clears.
- [ ] `[A]` Shipment allocation serves deposits in deposit-date order.

## Pitfalls

- **Unit status edited from a dropdown** → one car sold to two customers → guarded reservation.
- **Over price folded into the car price** → wrong VAT base and disputes → its own visible line.
- **Licensing fees booked as revenue** → inflated sales and wrong tax → pass-through accounts.
- **Lien released when the last cheque is received** → title lost on a bounced cheque → release on clearance.

## Related

`domains/automotive/vehicle-history.md` · `domains/fintech/installments.md` · `domains/accounting/cheques-post-dated.md` · `domains/real-estate/contracts.md` · `domains/hr/bonuses-commissions.md` · `backend/workflows/state-machines.md`
