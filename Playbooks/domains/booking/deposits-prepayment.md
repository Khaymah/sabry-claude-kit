# Booking deposits and prepayment

- **Situation:** "ادفع عربون عشان الحجز يتأكد", a deposit or full prepayment for an appointment, court, table or session, pay by card, wallet, InstaPay or a Fawry code, a payment link sent on WhatsApp for a phone booking, "دفعت والحجز لسه معلق", the customer paid after the hold expired, the deposit deducted from the final bill.
- **Skip when:** nothing is paid before the visit; a retail layaway (`domains/retail/layaway-deposits.md`); the gateway mechanics alone (`domains/payments-egypt/gateway-checkout.md`, `domains/payments-egypt/fawry-reference-pay.md`).
- **Decision:** the deposit amount is computed on the server from the service row and snapshotted on a `Held` booking whose hold length depends on the payment method; only a verified provider result for the exact amount and currency confirms it, in one transaction that records the payment once and flips the booking with a conditional `UPDATE` (reviving an expired hold through the exclusion constraint), and any payment that cannot confirm a booking becomes a refund row in that same transaction. Deposit rules, hold lengths, the "late payment" choice and codes are the owner's or the project's when stated; server-side amounts, amount matching, the idempotency key and the refund path are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One payment method, fixed deposit per service, manual refunds |
| Standard | Card, wallet and Fawry, percentage deposits, payment links for phone bookings, automatic refunds |
| Advanced | Deposits by customer risk (repeated no-shows), deposits applied to a POS bill, many tenants with their own merchant accounts |

## Rules

### Minimum — always, never cut

- The client sends the service, resource and `StartsAt` only. `DepositMinor` comes from the service row (`DepositKind` `None`, `Fixed`, `PercentBps`, `Full`) in integer piasters, half-up once (`backend/data/money.md`); a deposit or price in the body is ignored.
- The booking stores `PriceMinor`, `DepositMinor`, `PaidMinor` and the policy snapshot at creation (`domains/booking/cancellations.md`); later price or rule changes never touch it.
- A booking that needs a deposit is created `Held` with `HoldExpiresAt` through the double-booking insert (`domains/booking/double-booking.md`); it occupies the slot until paid or expired.
- "Pay" takes an `Idempotency-Key`; our payment attempt id is the provider's merchant order id, so a retried tap never opens a second charge (`backend/reliability/idempotency.md`).
- Only a verified callback or our own status inquiry marks money received; the provider's amount and currency must equal the booking's `DepositMinor` and currency, else the attempt is `Mismatch` and the booking stays `Held`.
- A payment that arrives for a booking that is cancelled, already paid, already started, or whose slot was taken is kept and refunded (`CreateRefund` of `domains/billing/refunds.md`), never dropped and never silently confirmed.

### Standard — adds

- Hold length by method: card and wallet default 10 minutes; a Fawry or InstaPay reference holds until `min(reference expiry, StartsAt − 2 h)` and at most 24 h; inside 2 h of `StartsAt` only instant methods are offered.
- Phone bookings: staff create the `Held` booking and send a payment link with the same expiry (`domains/payments-egypt/payment-links.md`); the link carries an opaque token, never the booking id.
- Confirmation is one transaction: insert the `Payments` row (unique `(TenantId, Provider, ProviderTransactionId)`), then `UPDATE "Bookings" SET "Status" = 'Confirmed' … WHERE "Status" IN ('Held','Expired') AND "StartsAt" > now()` inside a savepoint; a `23P01` or no row turns into a `Pending` refund of the whole payment.
- Notifications ("الحجز اتأكد" or "اتعمل استرداد") are enqueued in the same transaction and sent after commit (`backend/reliability/background-jobs.md`).
- At the visit the deposit is applied to the final bill: `BalanceDueMinor = FinalTotalMinor − PaidMinor`; a final bill below the deposit refunds the difference or keeps it as customer credit by the owner's rule (`domains/billing/customer-credit-balance.md`), never a negative balance.
- Until the service is delivered or forfeited, a deposit is an advance from the customer, not revenue; when VAT is due on advances and how the forfeited part is treated are dated rules confirmed with the owner's accountant (`domains/billing/vat-egypt.md`).

### Advanced — adds

- Deposit rules by risk: customers with no-show strikes pay a higher deposit or full prepayment (`domains/booking/no-show-policies.md`); the rule is evaluated at booking and snapshotted.
- Per-tenant merchant accounts: the tenant comes from the connection whose secret verified the callback (`integrations/per-tenant-connections-credentials.md`), never from the payload.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Callback says 100.00 paid, booking deposit is 150.00 | Attempt `Mismatch`; booking stays `Held` and expires normally; alert to staff; the 100.00 is refunded by staff decision |
| Callback for the same transaction delivered three times | `ProcessedWebhooks` and the unique `(TenantId, Provider, ProviderTransactionId)` record it once; one confirmation, one notification |
| Card paid at 10:11, hold expired at 10:10, slot still free | The revive `UPDATE` from `Expired` succeeds through the exclusion constraint; booking `Confirmed` |
| Fawry paid next morning, slot taken by someone else overnight | Revive hits `23P01`; payment recorded, whole amount gets a `Pending` refund row, customer offered other slots |
| Customer paid by card, then also paid the old Fawry code | Second payment finds the booking `Confirmed`: no row updated, full refund of the second payment |
| Fawry reference requested at 21:00 for a 10:00 booking | Hold until 08:00 (`StartsAt − 2 h`), shorter than the code's own expiry; a payment after 08:00 follows the late path |
| Body posts `DepositMinor: 0` or `PriceMinor: 1` | Ignored; amounts come from the service row |
| Final bill 300.00, deposit paid 500.00 | 200.00 refunded or kept as credit per owner rule; balance due 0 |
| Customer starts payment on another tenant's or customer's booking id | `404 BOOKING_NOT_FOUND`; no attempt created |
| Data at 100×: 5,000 Ramadan evening bookings with deposits, 80 callbacks/s | Handler records and enqueues; confirmation touches one payment row and one booking by primary key; expiry job uses the partial index `(TenantId, ResourceId, HoldExpiresAt) WHERE "Status" = 'Held'` |
| Twice / parallel: "pay" tapped twice, or callback and our status inquiry land together | Same `Idempotency-Key` returns the same attempt; the unique payment row and the conditional `UPDATE` let one confirm, the other returns `AlreadyRecorded` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function ApplyVerifiedDeposit(R: TVerifiedPayment, Clock: TClock) {
  const Now = Clock.Now()
  return db.transaction(async (Tx) => {
    const [Booking] = await Tx.select({ Id: Bookings.Id, DepositMinor: Bookings.DepositMinor, Currency: Bookings.Currency })
      .from(Bookings).where(and(eq(Bookings.TenantId, R.TenantId), eq(Bookings.Id, R.BookingId)))
    if (!Booking) throw new AppError("BOOKING_NOT_FOUND", 404)
    const [Pay] = await Tx.insert(Payments).values({
      TenantId: R.TenantId, Provider: R.Provider, ProviderTransactionId: R.TransactionId, ReferenceType: "Booking", ReferenceId: Booking.Id,
      AmountMinor: R.AmountMinor, Currency: R.Currency, Status: "captured",
    }).onConflictDoNothing().returning()
    if (!Pay) return "AlreadyRecorded"
    if (R.AmountMinor !== Booking.DepositMinor || R.Currency !== Booking.Currency) {
      await Enqueue(Tx, R.TenantId, "Booking.DepositMismatch", { BookingId: Booking.Id, PaymentId: Pay.Id })
      return "Mismatch"
    }
    let Confirmed = false
    try {
      Confirmed = await Tx.transaction(async (Sp) => {
        const Rows = await Sp.update(Bookings)
          .set({ Status: "Confirmed", HoldExpiresAt: null, PaidMinor: sql`${Bookings.PaidMinor} + ${R.AmountMinor}`, PaymentId: Pay.Id })
          .where(and(eq(Bookings.TenantId, R.TenantId), eq(Bookings.Id, Booking.Id), inArray(Bookings.Status, ["Held", "Expired"]), gt(Bookings.StartsAt, Now)))
          .returning({ Id: Bookings.Id })
        return Rows.length === 1
      })
    } catch (Err) {
      if (PgCode(Err) !== "23P01") throw Err
    }
    if (!Confirmed) {
      await CreateRefund(Tx, R.TenantId, Pay.Id, R.AmountMinor, { Type: "Booking", Id: Booking.Id })
      await Enqueue(Tx, R.TenantId, "Booking.PaidButNotConfirmed", { BookingId: Booking.Id, PaymentId: Pay.Id })
      return "Refunding"
    }
    await Enqueue(Tx, R.TenantId, "Booking.Confirmed", { BookingId: Booking.Id })
    return "Confirmed"
  })
}
```

`TVerifiedPayment` is built only after the signature or our status inquiry passed, with `TenantId` from the verified connection and `BookingId` from our own attempt row. A mismatched amount keeps the money visible as a captured payment for staff to refund by decision. The savepoint keeps the transaction usable after `23P01`, so the refund row commits with the payment.

## Verify

- [ ] `[M]` A tampered deposit in the request is ignored; the attempt uses the service's amount.
- [ ] `[M]` A callback with a different amount or currency never confirms the booking.
- [ ] `[S]` Replaying the same callback 5 times yields one payment, one confirmation, one notification.
- [ ] `[S]` Paying after the slot was re-taken creates exactly one `Pending` refund for the full amount.
- [ ] `[S]` A Fawry hold never extends past `StartsAt − 2 h`.
- [ ] `[A]` A customer with two no-show strikes is asked for full prepayment, and the rule is stored on the booking.

## Pitfalls

- **Confirming on the browser's redirect** → anyone can fake "success" → verified callback or inquiry only.
- **A 10-minute hold for a Fawry code** → every cash payer lands on the late path → hold by method.
- **Dropping a late payment with "booking expired"** → the customer paid and has nothing → refund row in the same transaction.
- **Booking deposits as revenue on payment day** → wrong revenue and tax periods → advance until delivered, per the accountant.

## Related

`domains/booking/double-booking.md` · `domains/booking/cancellations.md` · `domains/booking/no-show-policies.md` · `domains/billing/refunds.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/fawry-reference-pay.md` · `backend/reliability/idempotency.md`
