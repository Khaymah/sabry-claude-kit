# Layaway and deposits

- **Situation:** the customer pays a deposit (عربون / حجز) and the shop holds the goods until the rest is paid: furniture, appliances, wedding dresses, gold-free jewellery, school uniforms; several part payments at any branch, "he paid 3 times, how much is left?", the customer cancels and wants his money, the hold expired, the price rose in the meantime, "the item we held for him was sold".
- **Skip when:** the goods leave with the customer and he pays later (`domains/retail/customer-credit-ledger.md` or `domains/fintech/installments.md`); a pre-order for stock that does not exist yet (`domains/commerce/pre-orders-backorders.md`).
- **Decision:** a layaway is a document with line snapshots priced at creation, a stock reservation per line held for its whole term, and append-only `LayawayPayments`; each payment raises the cached `PaidMinor` by a guarded relative update that never passes `TotalMinor`, cash posts to the current drawer shift as a deposit (not a sale), and only full payment at pickup turns it into a POS sale with stock and revenue; cancellation and expiry follow the fee policy snapshotted at creation and release the reservation in the same transaction. Deposit minimum, term, fees and the tax point are the owner's and accountant's rules; snapshotted prices, the guarded payment update and the reservation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A handful of holds, one branch, deposit then full payment |
| Standard | Part payments at any branch, term and expiry reminders, cancellation fees, refunds |
| Advanced | Hundreds of active layaways, store credit on expiry, payment links, aging of deposits |

## Rules

### Minimum — always, never cut

- `Layaways (Id, TenantId, BranchId, CustomerId, Number, Status, TotalMinor, PaidMinor, MinDepositMinor, FeeBps, ExpiresAt, PolicyVersion, Version, CreatedAt)` with `CHECK ("PaidMinor" BETWEEN 0 AND "TotalMinor")`; `Status` in `Active`, `Completed`, `Cancelled`, `Expired`. `LayawayLines` snapshot product, quantity, unit price, gross and VAT at creation, priced by `ResolvePrice` (`domains/retail/branch-pricing.md`); later price changes never touch them.
- Creation reserves stock per line in the same transaction (`domains/inventory/reservations.md`, `OwnerType = 'Layaway'`) with `ExpiresAt` = the layaway's end plus the grace days, and takes the first payment of at least `MinDepositMinor` (default 20% of the total); short → `409 DEPOSIT_TOO_LOW`; no stock → `409 OUT_OF_STOCK`.
- A payment is `UPDATE "Layaways" SET "PaidMinor" = "PaidMinor" + $a WHERE "TenantId" = $t AND "Id" = $id AND "Status" = 'Active' AND "PaidMinor" + $a <= "TotalMinor" RETURNING` plus a `LayawayPayments` row unique `(TenantId, IdempotencyKey)`; over the remaining → `409 PAYMENT_EXCEEDS_BALANCE` with `RemainingMinor`; not active → `409 LAYAWAY_NOT_ACTIVE`.
- Cash deposits post `PostCash(…, "PayIn", amount, { Type: "LayawayPayment", Id })` on the current shift (`domains/restaurants/cash-drawer-shifts.md`); the Z report shows them as deposits, never as sales.
- A layaway or payment id of another tenant → `404 LAYAWAY_NOT_FOUND`; amounts are positive integers in piasters at the edge.

### Standard — adds

- Pickup when `PaidMinor = TotalMinor`: one transaction moves `Active → Completed`, creates a closed `Retail` order from the snapshot lines with a `Layaway` tender equal to the total, converts each reservation (the `domains/inventory/reservations.md` convert writes the `Sale` movement and lowers `Quantity` and `Reserved` in one `UPDATE`; no extra `MoveStock`), and takes the receipt number; revenue and the e-receipt happen here.
- Tax point of deposits (VAT on the advance when received, or on the sale at pickup) is a dated tenant policy confirmed by the owner's accountant (`domains/billing/vat-egypt.md`); deposits are a liability (customer deposits) until pickup.
- Cancellation by the customer: fee = `min(PaidMinor, TotalMinor × FeeBps ÷ 10000)` from the snapshot; refund = paid − fee, in cash from today's shift or as store credit per the policy; the reservation is released; all in one transaction guarded by `Status = 'Active'`.
- Expiry job (daily, Cairo end of day through `DayBounds`): reminders 7 and 2 days before, then `Active → Expired` with the same fee rule and the deposit kept as store credit by default (forfeiting a deposit is a legal question: confirm with the owner's lawyer). Extending the term extends the reservations in the same transaction, capped by the owner's maximum.
- Payments allowed at any branch of the tenant; the goods stay reserved at the creating branch; pickup elsewhere is a transfer first (`domains/inventory/transfers.md`).
- The held item is physically tagged with the layaway number; a count that cannot find it raises a stock adjustment and a task, never a silent cancel.

### Advanced — adds

- Payment links for the remaining balance (`domains/payments-egypt/payment-links.md`), applied through the same guarded update keyed by the provider's event id.
- Deposit aging report: active layaways by days to expiry and percent paid.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Sofa 24,000.00, deposit 3,000.00 with a 20% minimum | `409 DEPOSIT_TOO_LOW`, `Details: { MinDepositMinor: "480000" }`; nothing reserved |
| Price rises to 27,000.00 after creation | Layaway stays 24,000.00; pickup sells at the snapshot |
| Payment of 5,000.00 when 3,000.00 remains | `409 PAYMENT_EXCEEDS_BALANCE`, `RemainingMinor` 300000; the cashier takes 3,000.00 |
| Third payment completes the total | `PaidMinor = TotalMinor`; status stays `Active` until pickup; pickup creates the sale and receipt |
| Customer cancels after paying 10,000.00, fee 10% of 24,000.00 | Fee 2,400.00; refund 7,600.00 from today's shift or as store credit; reservation released |
| Expiry day passes at 23:59 Cairo with 6,000.00 paid | Status `Expired`; 6,000.00 minus the fee kept as store credit (the owner's policy) and the stock released |
| Deposit paid at branch B for goods held at branch A | Cash on branch B's shift; the layaway and its reservation stay at branch A |
| Old paper deposits entered at go-live | Created with their real dates and one payment row each referencing `Import`; reservations checked against current stock |
| Layaway number of another tenant typed in | `404 LAYAWAY_NOT_FOUND` |
| Data at 100×: 20,000 active layaways, daily expiry job | Partial index `(TenantId, ExpiresAt) WHERE "Status" = 'Active'`; the job expires in batches of 500 with `FOR UPDATE SKIP LOCKED` |
| Twice / parallel: two payments of 3,000.00 against 3,000.00 remaining at two tills | The guarded update lets one through; the other gets `409 PAYMENT_EXCEEDS_BALANCE` and its cash row rolls back |
| Twice / parallel: expiry job and a cancellation at the same moment | Both guard on `Status = 'Active'`; one wins, the other sees `409 LAYAWAY_NOT_ACTIVE` or skips |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AddLayawayPayment(Ctx: TPosCtx, LayawayId: string, Tender: "Cash" | "Card" | "Wallet" | "InstaPay", AmountMinor: bigint) {
  if (AmountMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "too_small" }])
  return db.transaction(async (Tx) => {
    const [Pay] = await Tx.insert(LayawayPayments).values({ TenantId: Ctx.TenantId, LayawayId, Tender, AmountMinor, BranchId: Ctx.BranchId, CreatedBy: Ctx.UserId, IdempotencyKey: Ctx.RequestKey })
      .onConflictDoNothing({ target: [LayawayPayments.TenantId, LayawayPayments.IdempotencyKey] }).returning({ Id: LayawayPayments.Id })
    if (!Pay) return null
    const [L] = await Tx.update(Layaways).set({ PaidMinor: sql`${Layaways.PaidMinor} + ${AmountMinor}`, Version: sql`${Layaways.Version} + 1` })
      .where(and(eq(Layaways.TenantId, Ctx.TenantId), eq(Layaways.Id, LayawayId), eq(Layaways.Status, "Active"), sql`${Layaways.PaidMinor} + ${AmountMinor} <= ${Layaways.TotalMinor}`))
      .returning({ PaidMinor: Layaways.PaidMinor, TotalMinor: Layaways.TotalMinor })
    if (!L) {
      const [Cur] = await Tx.select({ Status: Layaways.Status, PaidMinor: Layaways.PaidMinor, TotalMinor: Layaways.TotalMinor }).from(Layaways)
        .where(and(eq(Layaways.TenantId, Ctx.TenantId), eq(Layaways.Id, LayawayId)))
      if (!Cur) throw new AppError("LAYAWAY_NOT_FOUND", 404)
      if (Cur.Status !== "Active") throw new AppError("LAYAWAY_NOT_ACTIVE", 409, { Status: Cur.Status })
      throw new AppError("PAYMENT_EXCEEDS_BALANCE", 409, { RemainingMinor: String(Cur.TotalMinor - Cur.PaidMinor) })
    }
    if (Tender === "Cash") await PostCash(Tx, Ctx.TenantId, Ctx.DrawerId, "PayIn", AmountMinor, { Type: "LayawayPayment", Id: Pay.Id }, Ctx.UserId)
    return { ...L, RemainingMinor: L.TotalMinor - L.PaidMinor }
  })
}

export const CancellationFee = (PaidMinor: bigint, TotalMinor: bigint, FeeBps: bigint) => {
  const Fee = (TotalMinor * FeeBps + 5_000n) / 10_000n
  return Fee < PaidMinor ? Fee : PaidMinor
}
```

The thrown errors roll back the payment row, so a refused payment leaves no trace; a retried request finds its idempotency key and returns `null`, which the route answers with the stored result. Card and wallet tenders are approved at the terminal before this call (`domains/retail/pos-sale-flow.md`).

Other stacks: the guarded relative update works in any ORM; never compute the remaining balance in the client.

## Verify

- [ ] `[M]` Parallel payments never push `PaidMinor` above `TotalMinor` (the `CHECK` and the guard).
- [ ] `[M]` A reserved layaway item cannot be sold at the till (`Quantity - Reserved` guard).
- [ ] `[S]` Cancelling refunds paid minus the snapshot fee and releases stock exactly once.
- [ ] `[S]` Deposits appear in the Z report as deposits and in sales only on pickup.
- [ ] `[A]` A payment link paid twice by the provider credits once.

## Pitfalls

- **Revenue booked at the deposit** → sales inflated, VAT wrong if the customer cancels → liability until pickup unless the accountant says otherwise.
- **No reservation, just a note** → the held sofa is sold to someone else → stock reservation for the whole term.
- **Fee rule read at cancellation time** → customers charged a policy they never agreed to → snapshot the policy.
- **Reservation shorter than the layaway** → the release job frees held stock early → reservation end = layaway end plus grace, extended together.

## Related

`domains/inventory/reservations.md` · `domains/retail/pos-sale-flow.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/retail/branch-pricing.md` · `domains/billing/vat-egypt.md` · `backend/reliability/idempotency.md`
