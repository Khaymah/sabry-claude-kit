# Maintenance and blocked time

- **Situation:** closing a court for resurfacing, a laser device for calibration, a room for deep cleaning, a staff training morning, "الجهاز عطل ولازم نقفله النهارده", weekly maintenance every Monday morning, a block added on top of existing bookings, one of four lanes closed, reopening early.
- **Skip when:** regular closed hours and holidays (rules and exceptions in `domains/booking/availability.md`); a rental unit sent to the workshop is already a blocking row in `domains/booking/rentals-equipment-vehicles.md`.
- **Decision:** a block is a row in the bookings table (`Kind = 'Block'`, `Status = 'Confirmed'`, a reason, no customer) so the same exclusion constraint guards it in both directions: a block cannot be placed over held or confirmed bookings unless a permitted user forces it, and forcing cancels exactly the overlapping bookings as business cancellations (full refund, notification) in the same transaction that inserts the block; capacity resources reduce capacity by a guarded update instead. Reasons, who may force and codes are the owner's or the project's when stated; the shared constraint, the explicit list of affected bookings and full refunds are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff block a resource for a period with a reason |
| Standard | Conflicts listed, forced blocks with refunds and notifications, repeating maintenance, early reopening |
| Advanced | Partial capacity blocks, blocks across many resources at once, maintenance planned around booking demand |

## Rules

### Minimum — always, never cut

- Blocks live in `Bookings` with `Kind = 'Block'`, `Status = 'Confirmed'`, `CustomerId` null, `Reason` (1–200 characters) and `CreatedBy`; the exclusion constraint of `domains/booking/double-booking.md` covers them, so no availability code path can forget them.
- Inserting a block that overlaps a held or confirmed booking fails with `23P01`; answer `409 BLOCK_CONFLICTS` with the ids and times of the overlapping bookings (read after the failure, within the tenant), never a silent partial block.
- Public slot endpoints show blocked time as unavailable without the reason; staff screens show the reason.
- Only users with `Booking.ManageBlocks` create, extend or end blocks; resource ids are loaded through the tenant and location scope (foreign id → `404`).

### Standard — adds

- Force: with `Booking.ForceBlock`, the same transaction locks the overlapping `Held`/`Confirmed` bookings `FOR UPDATE` in id order, refuses with `409 BLOCK_CONFLICTS` if any of them already started, else cancels them as business-initiated (full refund through `CreateRefund` of `domains/billing/refunds.md`, no fee, notification and reschedule offer via the outbox), then inserts the block; a booking created in between makes the insert fail and the whole force retries or returns `409 BLOCK_CONFLICTS`.
- The force request carries the conflict list the user saw (`ExpectedBookingIds`); if the locked set differs, abort with `409 BLOCK_CONFLICTS_CHANGED` so nobody cancels a booking they never saw.
- Expired holds in the range are set `Expired` in the same transaction before the insert, exactly like the booking insert.
- Extend a block with one `UPDATE` of its range (the constraint checks the new part); end early with `UPDATE … SET "EndsAt" = $now`, which frees the rest and writes a `SlotFreed` outbox row for waitlists (`domains/booking/waitlists.md`).
- Repeating maintenance ("every Monday 08:00–10:00") is a series materialised as block rows for the rolling horizon (`domains/booking/recurring.md`); occurrences that conflict are reported to staff, not skipped silently.
- Audit every block, force and early end with actor, reason and affected bookings (`backend/data/audit-log.md`).

### Advanced — adds

- Partial capacity (one of four lanes, 10 of 30 class places): `UPDATE "Slots" SET "Capacity" = "Capacity" - $n WHERE "Id" = $s AND "Taken" <= "Capacity" - $n RETURNING`; no row → `409 CAPACITY_IN_USE`.
- Blocks across several resources (whole floor) insert one row per resource in one transaction ordered by `ResourceId`; any conflict rolls back all.
- A planning view shows the least-booked windows of the next weeks so maintenance goes where it cancels nobody.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Block 08:00–12:00 on a court with a 10:00 booking | `409 BLOCK_CONFLICTS` listing the 10:00 booking; nothing inserted |
| Manager forces the same block | 10:00 booking cancelled by the business, full refund row, customer notified with alternatives, block inserted, all in one transaction |
| A new booking is inserted between the conflict list and the force | Locked set differs from `ExpectedBookingIds` → `409 BLOCK_CONFLICTS_CHANGED`; nothing cancelled |
| Block over a hold whose payment is in flight | Hold is a conflict like a booking; forcing cancels it and a later payment follows the late-payment refund path (`domains/booking/deposits-prepayment.md`) |
| Device breaks at 13:20 with a session running until 14:00 | Even a forced block returns `409 BLOCK_CONFLICTS` naming the running session; staff finish it (shorten to now), move or cancel it, then block; never auto-cancelled mid-service |
| Maintenance ends at 11:00 instead of 12:00 | `EndsAt` set to now; 11:00–12:00 offered again; waitlist matcher runs |
| Monday maintenance series meets an existing booking on one Monday | That occurrence is reported as conflicting; other Mondays are blocked |
| Reason text `<script>…` | Stored as plain text, rendered escaped on staff screens (`security/xss-user-content.md`) |
| Staff of tenant A posts a block on tenant B's resource id | `404 RESOURCE_NOT_FOUND`; no row |
| Data at 100×: floor block on 60 rooms with 400 bookings | Conflicts read in one query with `inArray` on the gist index; forced cancellations are one `UPDATE … WHERE "Id" IN (…)` in one transaction; refunds and notifications go to the outbox, never sent inline |
| Twice / parallel: two managers force overlapping blocks on one resource | The bookings' row locks serialise them: the second finds its listed bookings already cancelled → `409 BLOCK_CONFLICTS_CHANGED`, or (nothing listed) its insert hits `23P01` against the first block → `409 BLOCK_CONFLICTS`; one block, each booking cancelled and refunded once |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function ForceBlock(Ctx: TStaffCtx, ResourceId: string, From: Date, To: Date, Reason: string, ExpectedBookingIds: string[], Now: Date) {
  try {
    return await db.transaction(async (Tx) => {
      await Tx.update(Bookings).set({ Status: "Expired" })
        .where(and(eq(Bookings.TenantId, Ctx.TenantId), eq(Bookings.ResourceId, ResourceId), eq(Bookings.Status, "Held"), lte(Bookings.HoldExpiresAt, Now)))
      const Hit = await Tx.select({ Id: Bookings.Id, StartsAt: Bookings.StartsAt, PaidMinor: Bookings.PaidMinor, PaymentId: Bookings.PaymentId }).from(Bookings)
        .where(and(eq(Bookings.TenantId, Ctx.TenantId), eq(Bookings.ResourceId, ResourceId), eq(Bookings.Kind, "Booking"), inArray(Bookings.Status, ["Held", "Confirmed"]),
          lt(Bookings.OccupiedFrom, To), gt(Bookings.OccupiedUntil, From)))
        .orderBy(Bookings.Id).for("update")
      const Seen = new Set(ExpectedBookingIds)
      if (Hit.length !== Seen.size || Hit.some((B) => !Seen.has(B.Id))) throw new AppError("BLOCK_CONFLICTS_CHANGED", 409, { BookingIds: Hit.map((B) => B.Id) })
      const Running = Hit.filter((B) => B.StartsAt <= Now)
      if (Running.length) throw new AppError("BLOCK_CONFLICTS", 409, { BookingIds: Running.map((B) => B.Id) })
      if (Hit.length) await Tx.update(Bookings).set({ Status: "Cancelled", CancelledAt: Now, CancelledBy: Ctx.UserId, Reason: "BusinessBlock" })
        .where(and(eq(Bookings.TenantId, Ctx.TenantId), inArray(Bookings.Id, Hit.map((B) => B.Id))))
      for (const B of Hit) if (B.PaidMinor > 0n && B.PaymentId) await CreateRefund(Tx, Ctx.TenantId, B.PaymentId, B.PaidMinor, { Type: "Booking", Id: B.Id })
      await EnqueueMany(Tx, Ctx.TenantId, Hit.map((B) => ({ Name: "Booking.CancelledByBusiness", Data: { BookingId: B.Id } })))
      const [Block] = await Tx.insert(Bookings).values({
        TenantId: Ctx.TenantId, Kind: "Block", ResourceId, StartsAt: From, EndsAt: To, OccupiedFrom: From, OccupiedUntil: To,
        Status: "Confirmed", PriceMinor: 0n, DepositMinor: 0n, PaidMinor: 0n, Currency: "EGP", Reason, CreatedBy: Ctx.UserId,
      }).returning()
      await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "ResourceBlocked", EntityId: Block.Id, Data: { Cancelled: Hit.map((B) => B.Id) } })
      return Block
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("BLOCK_CONFLICTS", 409)
    throw Err
  }
}
```

The caller has verified the resource through the tenant and location scope, `From < To`, a range of at most 31 days, at most 500 `ExpectedBookingIds` and the `Booking.ForceBlock` permission. A booking that already started is never cancelled by a force: it comes back as a conflict for staff to finish (shorten to now), move or cancel by hand. Bookings locked here cannot change status underneath; a booking inserted after the `SELECT` makes the block insert fail with `23P01`, rolling back every cancellation. `PaidMinor` is what the booking collected, so the refund is the full amount.

## Verify

- [ ] `[M]` A block over a confirmed booking fails at the database and lists the booking.
- [ ] `[M]` Public slots never return blocked time, and never the reason.
- [ ] `[S]` A forced block cancels exactly the listed bookings, with one full refund row each, in one transaction.
- [ ] `[S]` A booking created between listing and forcing aborts the force with `BLOCK_CONFLICTS_CHANGED`.
- [ ] `[A]` Closing one of four lanes is refused while all four are taken.

## Pitfalls

- **Blocks in a separate table the slot query must remember** → one forgotten join and bookings land in maintenance → same table, same constraint.
- **Force that cancels "whatever overlaps now"** → bookings nobody reviewed get cancelled → compare with the list the user saw.
- **Applying the customer cancellation fee to a business block** → customers charged for our broken device → full refund.

## Related

`domains/booking/double-booking.md` · `domains/booking/cancellations.md` · `domains/booking/waitlists.md` · `domains/booking/recurring.md` · `domains/booking/rentals-equipment-vehicles.md` · `backend/data/audit-log.md`
