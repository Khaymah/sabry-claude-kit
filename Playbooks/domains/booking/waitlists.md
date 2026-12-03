# Waitlists for booked-up times

- **Situation:** "الميعاد محجوز، بلغني لو فضي", a waitlist for a day, a time range or a specific doctor, offering a freed slot to the next person, the offer expires, "two people were told the same slot is free".
- **Skip when:** seats in a class or course (`domains/education/enrollment.md`); restaurant tables (`domains/restaurants/table-reservations.md`); no booking is ever full.
- **Decision:** a waitlist entry asks for a window (service, optional resource, earliest and latest instant), not a slot; when a booking frees time, a job offers it to the earliest matching entry by inserting a `Held` booking for that customer through the exclusion constraint, with an offer expiry, and moves on to the next entry when it lapses. An offer is always a real hold, never a notification that sends several people racing. Offer length, order (first come, or a stored priority), broadcast mode and codes are the owner's or the project's when stated; the constraint, the tenant filter and claim-once processing stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff call people from a list; the system keeps the order |
| Standard | Automatic offers with holds and expiry, customer accepts online |
| Advanced | Priority tiers, broadcast offers for short notice, several resources per entry |

## Rules

### Minimum — always, never cut

- `WaitlistEntries (TenantId, CustomerId, ServiceId, ResourceId, WindowFrom, WindowTo, Status, OfferBookingId, OfferExpiresAt, CreatedAt)`, statuses `Waiting`, `Offered`, `Booked`, `Expired`, `Cancelled`.
- One active entry per request shape: unique `(TenantId, CustomerId, ServiceId, ResourceId, WindowFrom, WindowTo) NULLS NOT DISTINCT WHERE "Status" IN ('Waiting','Offered')`, because `ResourceId` is `NULL` for "any".
- Validation at the edge: `WindowFrom` in the future, `WindowTo > WindowFrom`, span at most 14 days, at most 5 active entries per customer → else `400 VALIDATION_FAILED` with `Details`, or `409 WAITLIST_LIMIT_REACHED`.
- Order is `CreatedAt, Id` (or a stored `Priority` first); never a position number that must be renumbered.
- The customer sees their own entries only (tenant and customer filter); other people on the list are never revealed.

### Standard — adds

- Freeing time (cancel, expiry, reschedule away, no-show release) writes a `SlotFreed` outbox row in the same transaction; a job claims each row once.
- The matcher locks the earliest `Waiting` entry whose window and resource fit the freed interval with `FOR UPDATE SKIP LOCKED`, inserts a `Held` booking for that customer (the same insert as `domains/booking/double-booking.md`), and sets the entry `Offered` with `OfferBookingId` and `OfferExpiresAt`; the notification goes out after commit.
- Fit means the entry's service and resource match the freed booking (the hold reuses its range) and the start is outside the minimum notice; offering a longer freed gap to a shorter service is the owner's option, with the hold range computed from that service's duration and buffers.
- Offer length shrinks near the start: `min(owner's TTL, half the time until start)`; inside the minimum notice nothing is offered.
- Accept = confirm the hold (`ConfirmHold`, conditional on `Held` and not expired) and set the entry `Booked`, in one transaction. A late accept is `409 OFFER_EXPIRED`.
- Expiry: the job that expires the hold writes a new `SlotFreed` in the same transaction, the entry becomes `Expired` (or returns to `Waiting` if the owner prefers), and the next entry is offered.
- When the customer books something matching by themselves, their entry for that window is closed in the same transaction.
- Paid services send the offer into the deposit flow (`domains/booking/cancellations.md`); the hold covers the payment time.
- Staff may offer to a chosen entry out of order with `Booking.ManageWaitlist` and a reason, audited.

### Advanced — adds

- Broadcast mode for short notice: offer to the first N entries as notifications; the first to book through the constraint wins and the others see "taken".
- Entries can name several acceptable resources; matching tries them in the customer's order.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Slot freed at 09:50 for 10:00 with 1-hour minimum notice | No offer; the slot stays open for walk-ins or direct booking |
| Freed slot booked directly before the job runs | The hold insert hits `23P01`; the entry stays `Waiting`; nothing is sent |
| Two slots free at once, one entry fits both | The entry is offered one slot; `Offered` entries are not matched again |
| Customer accepts at 10:00:01, offer expired at 10:00:00 | `409 OFFER_EXPIRED`; the slot has moved to the next entry |
| Customer cancels the entry while the offer is out | The hold is released in the same transaction and the next entry is offered |
| Window crosses Egypt's DST change | Windows are UTC instants; matching compares instants, not local strings |
| Customer of tenant A accepts an offer id from tenant B | `404 OFFER_NOT_FOUND`; accept loads by `TenantId` and `CustomerId` |
| Window of 6 months, or `WindowTo` before `WindowFrom` | `400 VALIDATION_FAILED` at the edge, `Details` on the window field; no entry |
| Entries whose window passed | A daily job (Cairo date) marks them `Expired`; they are never offered |
| Data at 100×: 20k waiting entries for one popular doctor | Match query walks partial index `(TenantId, ServiceId, CreatedAt, Id) WHERE "Status" = 'Waiting'` in queue order with resource and window as filters, `LIMIT 1 … SKIP LOCKED`; one freed slot touches one entry; the customer's list is capped at 5 active entries |
| Twice / parallel: two workers process the same `SlotFreed` row | The outbox row is claimed once with `SKIP LOCKED`; even if not, the exclusion constraint allows one hold |
| Twice / parallel: customer presses "join waitlist" twice | The partial unique index keeps one entry; the second request returns it |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function OfferFreedSlot(Freed: TFreedSlot, Now: Date, OfferTtlMs: number) {
  return db.transaction(async (Tx) => {
    const [Entry] = await Tx.select().from(WaitlistEntries)
      .where(and(eq(WaitlistEntries.TenantId, Freed.TenantId), eq(WaitlistEntries.ServiceId, Freed.ServiceId), eq(WaitlistEntries.Status, "Waiting"),
        or(isNull(WaitlistEntries.ResourceId), eq(WaitlistEntries.ResourceId, Freed.ResourceId)),
        lte(WaitlistEntries.WindowFrom, Freed.StartsAt), gte(WaitlistEntries.WindowTo, Freed.EndsAt)))
      .orderBy(WaitlistEntries.CreatedAt, WaitlistEntries.Id).limit(1).for("update", { skipLocked: true })
    if (!Entry) return null
    const ExpiresAt = new Date(Now.getTime() + Math.min(OfferTtlMs, (Freed.StartsAt.getTime() - Now.getTime()) / 2))
    try {
      const Hold = await Tx.transaction(async (Sp) => {
        const [Row] = await Sp.insert(Bookings).values({
          TenantId: Freed.TenantId, ResourceId: Freed.ResourceId, CustomerId: Entry.CustomerId, ServiceId: Freed.ServiceId,
          StartsAt: Freed.StartsAt, EndsAt: Freed.EndsAt, OccupiedFrom: Freed.OccupiedFrom, OccupiedUntil: Freed.OccupiedUntil,
          Status: "Held", HoldExpiresAt: ExpiresAt,
        }).returning()
        return Row
      })
      await Tx.update(WaitlistEntries).set({ Status: "Offered", OfferBookingId: Hold.Id, OfferExpiresAt: ExpiresAt })
        .where(and(eq(WaitlistEntries.Id, Entry.Id), eq(WaitlistEntries.TenantId, Freed.TenantId), eq(WaitlistEntries.Status, "Waiting")))
      await Enqueue(Tx, Freed.TenantId, "WaitlistOffer", { EntryId: Entry.Id })
      return Hold
    } catch (Err) {
      if (PgCode(Err) === "23P01") return null
      throw Err
    }
  })
}
```

The caller checks the minimum notice before calling. `Enqueue` is the outbox helper of `backend/reliability/background-jobs.md`, so the notification exists only if the hold committed. The savepoint keeps the transaction usable after a `23P01`, so the entry simply stays `Waiting`.

## Verify

- [ ] `[M]` Joining the same waitlist twice leaves one active entry.
- [ ] `[M]` A customer cannot see or accept another customer's or tenant's entry (`404`).
- [ ] `[S]` Cancelling a booking offers the slot to the earliest fitting entry only, as a `Held` booking.
- [ ] `[S]` An offer that lapses moves to the next entry within one job cycle.
- [ ] `[S]` Two workers on one freed slot create exactly one hold.
- [ ] `[A]` In broadcast mode, two customers accepting at once yield one booking and one "taken".

## Pitfalls

- **Notifying everyone on the list** → several people arrive for one slot → one hold per offer.
- **Storing a position number** → renumbering races and gaps → order by `CreatedAt, Id`.
- **Offering inside the minimum notice** → offers nobody can use → check before offering.

## Related

`domains/booking/double-booking.md` · `domains/booking/cancellations.md` · `domains/booking/availability.md` · `domains/booking/reminders-confirmations.md` · `domains/education/enrollment.md` · `backend/reliability/background-jobs.md`
