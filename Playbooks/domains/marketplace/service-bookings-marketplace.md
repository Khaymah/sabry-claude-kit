# Service bookings marketplace

- **Situation:** a platform where many independent providers sell time-based services (home cleaning, tutors, salons, doctors, technicians, photographers) and customers book and pay a slot on the platform: provider accepts or instant booking, the provider cancels or does not show up, the customer is not home, paying the provider after the service, "the provider took the customer's number and works with him directly", providers booking themselves to climb the ranking.
- **Skip when:** one business with its own staff (`domains/booking/double-booking.md`, `domains/booking/availability.md`); or the platform only lists providers and the customer pays them directly (`domains/marketplace/classifieds.md`).
- **Decision:** a booking is the `Bookings` row of `domains/booking/double-booking.md` plus `VendorId`, the price and the commission stored at confirmation; the slot is protected by the exclusion constraint per provider resource, and the provider's earnings enter the vendor ledger only when the booking is `Completed` (provider check-out confirmed by the customer, or no complaint 48 h after `EndsAt`), as `Pending` until the holding days pass. The provider sees the customer's exact address and a masked phone only from confirmation until 24 h after the service. Windows, fees and codes are defaults when the project has none; the constraint, the ledger and the data limits are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Instant booking, prepaid, provider marks done, staff handle complaints |
| Standard | Request-to-book with acceptance window, cancellation policy, no-shows, auto-complete, contact masking, linked-party checks |
| Advanced | Home-visit travel buffers by zone, provider check-in by location, proxy phone numbers, repeat-customer leakage scoring |

## Rules

### Minimum — always, never cut

- Overlap is rejected by the database: `EXCLUDE USING gist ("TenantId" WITH =, "ResourceId" WITH =, tstzrange("OccupiedFrom", "OccupiedUntil", '[)') WITH &&) WHERE ("Status" IN ('Held', 'Confirmed'))`, `23P01` → `409 SLOT_TAKEN` (`domains/booking/double-booking.md`). `ResourceId` is the provider's staff member or room, never the provider as a whole unless it has one.
- Price, duration and buffers come from the provider's service row on the server; the booking stores `PriceMinor`, the platform's customer fee as its own line, and `CommissionBps`/`CommissionMinor` resolved at confirmation (`domains/marketplace/commissions.md`).
- Payment confirms a `Held` booking with the guarded update of `double-booking.md`; a payment that arrives after the hold expired and the slot was re-taken is refunded, never confirmed over another booking.
- Earnings are written at `Completed`, not at payment: `Sale` (+ `PriceMinor`, the provider's price without the platform's customer fee) and `Commission` (−) entries in `VendorLedgerEntries` with `ReferenceType = 'Booking'` and `ReleaseOn` = Cairo date of completion + holding days (default 7), unique `(TenantId, ReferenceType, ReferenceId, Kind)` (`domains/marketplace/vendor-payouts.md`).
- Provider endpoints filter by `TenantId` and the session's `VendorId`; another provider's booking → `404 BOOKING_NOT_FOUND`. Before confirmation the provider sees first name, area and the service; the full address and the masked phone only while `Status = 'Confirmed'` and until `EndsAt` + 24 h.
- A customer linked to the provider (`IsLinkedParty` of `security/promo-coupon-abuse.md`: shared verified phone, card fingerprint, device or payout bank account) cannot book that provider: `403 PARTIES_LINKED`; fake bookings would buy reviews, ranking and platform-funded discounts.

### Standard — adds

- Request-to-book: the booking is `Held` with `HoldExpiresAt` = acceptance window (default 2 h, never past `StartsAt` − 1 h); the payment is authorised, captured on acceptance, voided on expiry; the expiry job and the accept action are both guarded updates on `Held`.
- Cancellation policy is snapshotted on the booking (`domains/booking/cancellations.md`); a customer cancellation fee is the provider's revenue (a `Sale` entry for the fee with its commission share), the rest refunded.
- Provider cancellation: full refund, a `ProviderCancelled` mark that counts in the provider's cancellation rate (`domains/marketplace/vendor-performance-penalties.md`), and the platform offers the customer other providers for the same slot.
- No-shows: a provider no-show reported by the customer is a dispute with the money still undistributed (`domains/marketplace/disputes.md`); a customer no-show reported by the provider charges the no-show fee from the snapshot after a 24 h window for the customer to contest.
- Auto-complete job: `UPDATE … SET "Status" = 'Completed' WHERE "Status" = 'Confirmed' AND "EndsAt" <= now() - interval '48 hours' AND no open dispute` (the bare column, so the partial index on `EndsAt` is used; `"EndsAt" + interval … <= now()` scans the whole index), pages of 500, one short transaction per booking with its ledger entries.
- Contact masking: until a booking is confirmed, messages are filtered for phone numbers (Arabic and Latin digits, spaced out), emails and links (`domains/messaging/in-app-chat.md`); after it, contact goes through in-app chat or a proxy number.
- Reviews only from `Completed` bookings, one per booking (`domains/marketplace/reviews-ratings.md`).
- Availability merges the provider's weekly rules, its blocked times and its external calendar busy blocks (`domains/booking/availability.md`, `domains/booking/calendar-sync.md`); showing a slot is advisory, the constraint decides.

### Advanced — adds

- Home visits: buffers between bookings come from the travel time between zones (`domains/maps/geocoding-distance.md`), so two back-to-back visits across the city are not both bookable.
- Provider check-in and check-out within 300 m of the customer's address with timestamps, kept as dispute evidence.
- Leakage score: a customer with two or more completed bookings with one provider who stops booking while the provider's cancellation rate with him rises is flagged for review.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two customers pay for the same provider slot at once | One insert commits; the other `23P01` → `409 SLOT_TAKEN` with nearby free slots |
| Provider does not accept a request within 2 h | Expiry job sets `Expired`; authorisation voided after commit; slot free; no ledger entry |
| Provider accepts at the same moment the hold expires | Both guarded on `Status = 'Held' AND "HoldExpiresAt" > now()`; one wins; a late accept gets `409 HOLD_EXPIRED` |
| Booking at 21:00 Cairo on a DST change day | Slots expanded in `Africa/Cairo` and stored in UTC; the provider sees 21:00 local |
| Customer reports provider no-show 30 minutes after `StartsAt` | Dispute opened; auto-complete skips the booking; no earnings until resolved |
| Provider tries to read the customer's address 3 days after the service | Address and phone not returned (null); first name and area only |
| Provider books his own service with a second account sharing his card fingerprint | `403 PARTIES_LINKED`; no booking, no review possible |
| Provider calls `/provider/bookings/:id` of another provider or tenant | `404 BOOKING_NOT_FOUND` |
| Data at 100×: 50k providers, 2M bookings a month | Overlap check through the constraint's gist index; provider calendars read `(TenantId, ResourceId, StartsAt)` for one week; auto-complete uses partial index `(EndsAt) WHERE "Status" = 'Confirmed'` in pages of 500 |
| Twice / parallel: auto-complete and the customer's "done" button on one booking | Guarded `WHERE "Status" = 'Confirmed'`: one transition, one `Sale` entry (unique key) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CompleteServiceBooking(Tx: TTx, TenantId: string, BookingId: string, ReleaseOn: string) {
  const [B] = await Tx.update(Bookings).set({ Status: "Completed", CompletedAt: sql`now()` })
    .where(and(eq(Bookings.TenantId, TenantId), eq(Bookings.Id, BookingId), eq(Bookings.Status, "Confirmed"),
      sql`NOT EXISTS (SELECT 1 FROM "Disputes" D WHERE D."TenantId" = ${TenantId} AND D."BookingId" = ${BookingId} AND D."Status" NOT IN ('Resolved', 'Withdrawn'))`))
    .returning()
  if (!B) return null
  const Base = { TenantId, VendorId: B.VendorId, ReferenceType: "Booking", ReferenceId: B.Id, Bucket: "Pending", ReleaseOn }
  const Written = await Tx.insert(VendorLedgerEntries).values([
    { ...Base, Kind: "Sale", AmountMinor: B.PriceMinor },
    { ...Base, Kind: "Commission", AmountMinor: -B.CommissionMinor },
  ]).onConflictDoNothing().returning({ AmountMinor: VendorLedgerEntries.AmountMinor })
  const Net = Written.reduce((S, E) => S + E.AmountMinor, 0n)
  await Tx.update(VendorBalances).set({ PendingMinor: sql`${VendorBalances.PendingMinor} + ${Net}` })
    .where(and(eq(VendorBalances.TenantId, TenantId), eq(VendorBalances.VendorId, B.VendorId)))
  return B
}

export async function ProviderBooking(TenantId: string, VendorId: string, BookingId: string) {
  const ContactOpen = sql<boolean>`${Bookings.Status} = 'Confirmed' AND now() < ${Bookings.EndsAt} + interval '24 hours'`
  const [Row] = await db.select({
    Id: Bookings.Id, Status: Bookings.Status, StartsAt: Bookings.StartsAt, EndsAt: Bookings.EndsAt,
    CustomerFirstName: Bookings.CustomerFirstName, Area: Bookings.Area,
    AddressLine: sql<string | null>`CASE WHEN ${ContactOpen} THEN ${Bookings.AddressLine} END`,
    ProxyPhone: sql<string | null>`CASE WHEN ${ContactOpen} THEN ${Bookings.ProxyPhone} END`,
  }).from(Bookings).where(and(eq(Bookings.TenantId, TenantId), eq(Bookings.VendorId, VendorId), eq(Bookings.Id, BookingId)))
  if (!Row) throw new AppError("BOOKING_NOT_FOUND", 404)
  return Row
}
```

`CompleteServiceBooking` is called by the customer's confirmation, the provider's check-out confirmed by the customer, and the auto-complete job; `null` means another path already completed it or a dispute is open (a dispute on a booking carries `BookingId` where `domains/marketplace/disputes.md` has `VendorOrderId`). The balance moves by what was actually inserted, so a replay can never add twice. The contact window is decided in SQL with the database clock, so a cached client cannot widen it.

Other stacks: the exclusion constraint is PostgreSQL; elsewhere lock the resource row, check overlap, insert, in one short transaction.

## Verify

- [ ] `[M]` 20 parallel bookings of one provider slot: one success, 19 `409 SLOT_TAKEN`.
- [ ] `[M]` No `Sale` entry exists for a booking that is not `Completed`.
- [ ] `[M]` A provider token reading another provider's booking gets 404; its own past booking returns no address or phone.
- [ ] `[S]` Auto-complete and customer confirmation in parallel write one `Sale` entry.
- [ ] `[S]` A linked customer account cannot book the provider.
- [ ] `[A]` Two home visits in zones 40 minutes apart cannot be booked back-to-back.

## Pitfalls

- **Earnings at payment time** → provider paid for a service that never happened → earnings at `Completed`, then holding days.
- **Full customer profile in the provider app** → providers export customers and take them off-platform → time-boxed minimal fields.
- **One `ResourceId` per provider company with five staff** → only one booking at a time, or overlaps if the constraint is dropped → a resource per staff member.

## Related

`domains/booking/double-booking.md` · `domains/booking/availability.md` · `domains/booking/cancellations.md` · `domains/booking/calendar-sync.md` · `domains/marketplace/vendor-payouts.md` · `domains/marketplace/commissions.md` · `domains/marketplace/disputes.md` · `domains/marketplace/reviews-ratings.md` · `domains/messaging/in-app-chat.md` · `security/promo-coupon-abuse.md`
