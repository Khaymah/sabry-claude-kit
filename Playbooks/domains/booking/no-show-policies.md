# No-show policies

- **Situation:** "العميل حجز ومجاش", marking a no-show, the grace period for late arrivals, keeping the deposit or charging a fee, customers who never show up being asked for a deposit next time, a blocked number, "اتعلمت no-show غلط وانا كنت جاي", no-show rates per staff or service.
- **Skip when:** the status change and fee mechanics of one booking are all that is asked (`domains/booking/cancellations.md` sets `NoShow` and applies the snapshot fee); restaurant tables use the release job of `domains/restaurants/table-reservations.md` and can still feed the strikes below.
- **Decision:** a no-show is a guarded `Confirmed → NoShow` transition after `StartsAt + Grace` from the policy snapshot, made by staff or by one job, that writes the fee as money movements (forfeit of the deposit or a fee row, never a mutated amount) and one `NoShowStrikes` row keyed by the booking; consequences (deposit required, prepayment, block) are computed from strikes in a rolling window per normalised phone at booking time, and reversing a mark is an audited transition that also reverses the fee and the strike. Grace, fees, windows, thresholds and codes are the owner's or the project's when stated; the guarded transition, the money as rows and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff mark no-shows by hand; history visible on the customer |
| Standard | Automatic marking after grace, deposit forfeit, strikes with a deposit rule, reversal |
| Advanced | Blocks with appeal, per-service rules, no-show analytics by staff, service and hour |

## Rules

### Minimum — always, never cut

- Mark is `UPDATE "Bookings" SET "Status" = 'NoShow', "NoShowAt" = $now WHERE "TenantId" = $t AND "Id" = $id AND "Status" = 'Confirmed' AND "StartsAt" + grace <= $now RETURNING`; earlier than the grace → `409 TOO_EARLY_FOR_NO_SHOW`.
- Grace and fee come from the booking's `PolicySnapshot` (`GraceMinutes`, `NoShowFeePercentBps` of `domains/booking/cancellations.md`, a percentage of `PriceMinor`), never from today's policy.
- A no-show never deletes the booking and never frees the past slot for reports; it does free the rest of the range for a walk-in when the booking is still running.
- Only staff with the permission may mark or reverse (`backend/auth/rbac.md`); the customer can never set their own status. Every mark and reversal is audited with actor and reason (`backend/data/audit-log.md`).
- Strikes are per tenant and per customer identity: the phone normalised by `NormalizePhone` (`domains/egypt/phone-numbers.md`), so `01xxxxxxxxx`, `+201…` and Arabic digits count as one person.

### Standard — adds

- A job every 5 minutes marks overdue bookings in batches of 1,000 over the partial index `("StartsAt") WHERE "Status" = 'Confirmed'`, calling the same guarded function; staff marking earlier wins by the same guard. A snapshot without `GraceMinutes` uses 15.
- Fee: with a deposit, the forfeited part is a `Forfeits (BookingId, PaymentId, AmountMinor)` row and any refundable remainder a `CreateRefund` row (`domains/billing/refunds.md`); without a deposit, the fee is a `CustomerCharges` row the customer pays at the next visit or through a link, never an automatic card charge unless the customer gave a stored-card consent for it (`domains/payments-egypt/saved-cards-tokenization.md`).
- `NoShowStrikes (TenantId, PhoneE164, BookingId, StruckAt, ReversedAt)` with unique `(TenantId, BookingId)`, written in the mark transaction.
- Booking-time rule: count active strikes for the phone in the last 90 days (default); 1 → reminder with confirm (`domains/booking/reminders-confirmations.md`), 2 → deposit required, 3+ → full prepayment (`domains/booking/deposits-prepayment.md`). The rule applied is stored on the booking.
- Reversal ("I was there"): guarded `NoShow → Completed` or `→ Cancelled` with a reason, sets `ReversedAt` on the strike, refunds the forfeit or voids the charge in the same transaction.
- Late arrival inside grace is seated normally; after a no-show mark, staff may serve them as a new walk-in booking, never by editing the old one.
- Group bookings mark each member's booking separately (`domains/booking/group-bookings.md`).

### Advanced — adds

- Blocks: a phone with N strikes is blocked from online booking for a period; the customer sees a neutral "call the branch" message, never the count; staff can lift a block with a reason.
- Reports: no-show rate by service, staff, weekday and hour, Ramadan versus normal evenings, so the owner tunes overbooking or deposits with data.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Staff marks no-show 5 minutes after start, grace 15 | `409 TOO_EARLY_FOR_NO_SHOW`; nothing changes |
| Customer arrives at minute 14 of a 15-minute grace | Checked in normally; the job later finds the booking not `Confirmed` and skips it |
| Customer arrives at minute 20, already marked | Served as a new walk-in booking if a slot is free; the strike stays unless staff reverse it with a reason |
| Policy changed from 50% to 100% fee after booking | The snapshot's 50% applies |
| Deposit 200.00, no-show fee 50% of a 600.00 price | Fee 300.00 capped at what was paid: 200.00 forfeited, 0 refunded; the extra 100.00 is a `CustomerCharges` row only if the owner enabled it |
| Same customer books with `+20 10…` and `010…` | One identity after normalisation; strikes add up |
| Reversal after the forfeit was posted | Forfeit row reversed by a refund row, strike `ReversedAt` set, audit entry; no row edited |
| Booking cancelled by the business, job runs later | Status is `Cancelled`; the guard matches nothing; no strike |
| Staff of tenant A posts a no-show on tenant B's booking id | `404 BOOKING_NOT_FOUND` from the tenant filter in the `WHERE`; no strike, no money |
| Data at 100×: 2M bookings a day | The 5-minute job reads only `Confirmed` rows past `StartsAt` through the partial index `("StartsAt") WHERE "Status" = 'Confirmed'`, 1,000 per batch; strikes counted with index `(TenantId, PhoneE164, StruckAt) WHERE "ReversedAt" IS NULL` at booking time, one query |
| Twice / parallel: job and staff mark the same booking at once | One guarded `UPDATE` returns a row; the other affects 0 rows and gets `409 BOOKING_NOT_CONFIRMED` (the job skips it); one forfeit, and the unique `(TenantId, BookingId)` keeps one strike |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MarkNoShow(TenantId: string, BookingId: string, ActorId: string, Clock: TClock) {
  const Now = Clock.Now()
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Bookings)
      .set({ Status: "NoShow", NoShowAt: Now })
      .where(and(eq(Bookings.TenantId, TenantId), eq(Bookings.Id, BookingId), eq(Bookings.Status, "Confirmed"),
        sql`${Bookings.StartsAt} + make_interval(mins => coalesce((${Bookings.PolicySnapshot} ->> 'GraceMinutes')::int, 15)) <= ${Now.toISOString()}::timestamptz`))
      .returning()
    if (!Row) {
      const [Seen] = await Tx.select({ Status: Bookings.Status }).from(Bookings).where(and(eq(Bookings.TenantId, TenantId), eq(Bookings.Id, BookingId)))
      if (!Seen) throw new AppError("BOOKING_NOT_FOUND", 404)
      throw new AppError(Seen.Status === "Confirmed" ? "TOO_EARLY_FOR_NO_SHOW" : "BOOKING_NOT_CONFIRMED", 409)
    }
    const FeeMinor = (Row.PriceMinor * BigInt(Row.PolicySnapshot?.NoShowFeePercentBps ?? 0) + 5_000n) / 10_000n
    const Forfeit = FeeMinor < Row.PaidMinor ? FeeMinor : Row.PaidMinor
    if (Forfeit > 0n) await Tx.insert(Forfeits).values({ TenantId, BookingId, PaymentId: Row.PaymentId!, AmountMinor: Forfeit })
    if (Row.PaidMinor > Forfeit) await CreateRefund(Tx, TenantId, Row.PaymentId!, Row.PaidMinor - Forfeit, { Type: "BookingNoShow", Id: BookingId })
    const Customer = await LoadCustomerPhone(Tx, TenantId, Row.CustomerId!)
    await Tx.insert(NoShowStrikes).values({ TenantId, PhoneE164: Customer.PhoneE164, BookingId, StruckAt: Now }).onConflictDoNothing()
    await WriteAudit(Tx, { TenantId, ActorId, Action: "BookingNoShow", EntityId: BookingId, Data: { Forfeit: Forfeit.toString() } })
    await Enqueue(Tx, TenantId, "Booking.NoShow", { BookingId })
    return Row
  })
}
```

The job calls the same function with a system actor. `LoadCustomerPhone` reads the stored, already-normalised `PhoneE164` through the tenant filter.

## Verify

- [ ] `[M]` Marking before the grace ends returns 409; marking another tenant's booking returns 404.
- [ ] `[M]` Changing the policy does not change a booked customer's grace or fee.
- [ ] `[S]` Job and staff marking in parallel produce one strike and one forfeit.
- [ ] `[S]` Two active strikes in 90 days make the next online booking require a deposit; a reversed strike does not count.
- [ ] `[S]` Reversal creates a refund row for the forfeit and leaves the original rows untouched.
- [ ] `[A]` A blocked phone sees the neutral message and staff can still book it with a reason.

## Pitfalls

- **Counting strikes by the typed phone string** → one person becomes three "new" customers → normalised phone.
- **Charging a saved card without consent for that use** → disputes and chargebacks → consented token or a pay-later charge.
- **Fixing a wrong mark by editing the row** → money and strikes disagree → reversal transition with refund.
- **Marking at `StartsAt`** → late but present customers are punished → grace from the snapshot.

## Related

`domains/booking/cancellations.md` · `domains/booking/deposits-prepayment.md` · `domains/booking/reminders-confirmations.md` · `domains/egypt/phone-numbers.md` · `domains/billing/refunds.md` · `backend/data/audit-log.md`
